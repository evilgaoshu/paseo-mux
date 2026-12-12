import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "../backend/protocol.js";
import {
  normalizePsTty,
  PS_MAX_BUFFER_BYTES,
  PS_PATH,
  PS_TABLE_TTL_MS,
  PS_TIMEOUT_MS,
  PsTableCache,
  monotonicNow,
  parsePsTableOutput,
  sharedPsTableCache,
  type PsTable,
  type PsTableCacheLike,
  type PsTableEntry,
} from "../backend/ps-table-cache.js";

export { normalizePsTty, parsePsTableOutput, type PsTable, type PsTableEntry };

const execFileAsync = promisify(execFile);
const PROC_SCAN_DEADLINE_MS = 2000;
/** One `/proc` table serves every pane inspected within this window (a tmux poll inspects all panes at once). */
const PROC_TABLE_TTL_MS = PS_TABLE_TTL_MS;
const PROC_SCAN_CONCURRENCY = 64;
/** Upper bound on processes visited by targeted `/proc/<pid>/task/<tid>/children` walking before falling back. */
const MAX_SUBTREE_PROCS = 512;

export interface TmuxPaneSeed {
  paneId: string;
  panePid: number;
  paneTty: string;
  paneCurrentCommand: string;
  paneCurrentPath: string;
}

/** Per-call inspection options. */
export interface TmuxInspectOptions {
  /**
   * Never reuse a process table scanned before this call. Write paths (prompt delivery, keystroke guards, launch and
   * restart checks) set it: a table up to {@link PROC_TABLE_TTL_MS} old can still show an agent that has since exited,
   * leaving its shell, whose stale `tpgid` would then make the shell look like the agent. Polling leaves it unset.
   */
  fresh?: boolean;
}

/** Inspect a pane's foreground process group; `fresh` forces a scan that starts after the call (see {@link TmuxInspectOptions}). */
export type TmuxProcessInspector = (seed: TmuxPaneSeed, options?: TmuxInspectOptions) => Promise<PaneProcessInfo>;

export interface ProcessInspectDeps {
  platform: NodeJS.Platform;
  readdir: (path: string) => Promise<string[]>;
  readFile: (path: string, encoding: "utf8") => Promise<string>;
  readlink: (path: string) => Promise<string>;
  execFile: (file: string, args: string[], options: { timeout: number; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;
  now: () => number;
  psTableCache?: PsTableCacheLike;
}

const defaultDeps: ProcessInspectDeps = {
  platform: process.platform,
  readdir: (path) => readdir(path),
  readFile: (path, encoding) => readFile(path, encoding),
  readlink: (path) => readlink(path),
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

export interface LinuxStatFields {
  comm: string;
  ppid: number;
  pgrp: number;
  tpgid: number;
  startTimeTicks: number | null;
}

/**
 * Parse `/proc/<pid>/stat` fields needed for foreground-group discovery and process-tree/runtime lookup:
 * field 2 = (comm), field 3 = state, field 4 = ppid, field 5 = pgrp, field 8 = tpgid, field 22 = starttime.
 */
export function parseLinuxProcStat(stat: string): LinuxStatFields | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close <= open) return null;
  const comm = stat.slice(open + 1, close);
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  // After comm: index 0 = state(3), 1 = ppid(4), 2 = pgrp(5), 3 = session(6), 4 = tty_nr(7), 5 = tpgid(8), ..., 19 = starttime(22)
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const tpgid = Number(fields[5]);
  if (!Number.isSafeInteger(ppid) || ppid < 0 || !Number.isSafeInteger(pgrp) || pgrp < 0 || !Number.isSafeInteger(tpgid)) {
    return null;
  }
  const startRaw = fields[19];
  let startTimeTicks: number | null = null;
  if (startRaw !== undefined && /^\d+$/.test(startRaw)) {
    const parsedStart = Number(startRaw);
    if (Number.isSafeInteger(parsedStart) && parsedStart >= 0) {
      startTimeTicks = parsedStart;
    }
  }
  return { comm, ppid, pgrp, tpgid, startTimeTicks };
}

function parseCmdline(raw: string): { argv: string[]; argv0: string | null; cmdline: string | null } {
  if (!raw) return { argv: [], argv0: null, cmdline: null };
  const parts = raw.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  if (!parts.length) return { argv: [], argv0: null, cmdline: null };
  return { argv: parts, argv0: parts[0] ?? null, cmdline: parts.join(" ") };
}

/** Parse whitespace-separated child PIDs from Linux `/proc/<pid>/task/<tid>/children`. */
export function parseLinuxProcChildren(raw: string): number[] {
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

function isMissingProcError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

interface LinuxChildrenResult {
  children: number[];
  /** True when permissions (`EACCES`/`EPERM`) or deadline prevented reading the full child list. */
  incomplete: boolean;
  /** True when `/proc/<pid>/task/<pid>/children` was missing (`ENOENT`/`ESRCH`). */
  missing: boolean;
}

async function readLinuxProcessChildren(
  pid: number,
  deps: ProcessInspectDeps,
  deadline: number,
): Promise<LinuxChildrenResult> {
  // Probe the main thread's `children` file first without calling `readdir`: on kernels without
  // CONFIG_PROC_CHILDREN (or synthetic `/proc` fixtures without `task/*/children`), this fails
  // immediately with zero `readdir` calls so the caller falls back cleanly to `scanProcTable`.
  let mainRaw: string;
  try {
    mainRaw = await deps.readFile(`/proc/${pid}/task/${pid}/children`, "utf8");
  } catch (err) {
    if (isMissingProcError(err)) return { children: [], incomplete: false, missing: true };
    return { children: [], incomplete: true, missing: false };
  }
  if (deps.now() > deadline) return { children: [], incomplete: true, missing: false };

  const childPids = new Set<number>(parseLinuxProcChildren(mainRaw));
  const mainTid = String(pid);
  let tids: string[];
  try {
    tids = await deps.readdir(`/proc/${pid}/task`);
  } catch (err) {
    if (isMissingProcError(err)) return { children: [...childPids], incomplete: false, missing: false };
    return { children: [], incomplete: true, missing: false };
  }

  const extraTids = tids.filter((tid) => tid !== mainTid && /^\d+$/.test(tid));
  for (let i = 0; i < extraTids.length; i += PROC_SCAN_CONCURRENCY) {
    if (deps.now() > deadline) return { children: [], incomplete: true, missing: false };
    const batch = extraTids.slice(i, i + PROC_SCAN_CONCURRENCY);
    let incomplete = false;
    const results = await Promise.all(
      batch.map(async (tid) => {
        try {
          return await deps.readFile(`/proc/${pid}/task/${tid}/children`, "utf8");
        } catch (err) {
          if (!isMissingProcError(err)) incomplete = true;
          return "";
        }
      }),
    );
    if (incomplete) return { children: [], incomplete: true, missing: false };
    for (const raw of results) {
      for (const childPid of parseLinuxProcChildren(raw)) {
        childPids.add(childPid);
      }
    }
  }
  return { children: [...childPids], incomplete: false, missing: false };
}

/**
 * Targeted O(subtree) foreground-group probe on Linux: walks `/proc/<pid>/task/<tid>/children`
 * starting from `panePid` (and directly seeds `fgPgid` in case the group leader was reparented),
 * reading `/proc/<pid>/stat` only for processes in the pane's subtree instead of all host PIDs.
 *
 * Returns `null` whenever a full `/proc` scan fallback is needed:
 * - `CONFIG_PROC_CHILDREN` is unavailable on the kernel (or in synthetic `/proc` fixtures)
 * - permission errors (`EACCES`/`EPERM`) or deadline/size limits make the subtree incomplete
 * - no live member was found in the subtree (e.g. exited group leader with reparented child)
 */
async function probeLinuxForegroundSubtree(
  panePid: number,
  shellStat: LinuxStatFields,
  fgPgid: number,
  deps: ProcessInspectDeps,
): Promise<Array<{ pid: number; comm: string }> | null> {
  const deadline = deps.now() + PROC_SCAN_DEADLINE_MS;
  const root = await readLinuxProcessChildren(panePid, deps, deadline);
  if (root.missing || root.incomplete || deps.now() > deadline) return null;

  const members: Array<{ pid: number; comm: string }> = [];
  if (shellStat.pgrp === fgPgid) {
    members.push({ pid: panePid, comm: shellStat.comm });
  }

  const visited = new Set<number>([panePid]);
  const queue: number[] = [];
  const enqueue = (pid: number) => {
    if (pid > 0 && !visited.has(pid)) {
      visited.add(pid);
      queue.push(pid);
    }
  };
  for (const childPid of root.children) enqueue(childPid);
  // Also seed `fgPgid` directly in case the foreground leader was reparented outside `panePid`'s subtree.
  if (fgPgid !== panePid) enqueue(fgPgid);

  let cursor = 0;
  while (cursor < queue.length) {
    if (deps.now() > deadline || visited.size > MAX_SUBTREE_PROCS) return null;
    const batch = queue.slice(cursor, cursor + PROC_SCAN_CONCURRENCY);
    cursor += batch.length;
    let subtreeIncomplete = false;
    const results = await Promise.all(
      batch.map(async (pid) => {
        let statRaw: string;
        try {
          statRaw = await deps.readFile(`/proc/${pid}/stat`, "utf8");
        } catch (err) {
          if (!isMissingProcError(err)) subtreeIncomplete = true;
          return null; // Exited (e.g. exited foreground group leader)
        }
        const parsed = parseLinuxProcStat(statRaw);
        if (!parsed) return null;
        const childRes = await readLinuxProcessChildren(pid, deps, deadline);
        if (childRes.incomplete) {
          subtreeIncomplete = true;
          return null;
        }
        return { pid, parsed, children: childRes.children };
      }),
    );
    if (subtreeIncomplete) return null;
    for (const res of results) {
      if (!res) continue;
      if (res.parsed.pgrp === fgPgid) {
        members.push({ pid: res.pid, comm: res.parsed.comm });
      }
      for (const childPid of res.children) enqueue(childPid);
    }
  }

  if (deps.now() > deadline || visited.size > MAX_SUBTREE_PROCS) return null;
  return members.length > 0 ? members : null;
}

interface ProcTable {
  /** Process ids grouped by process group id. */
  byPgrp: Map<number, Array<{ pid: number; comm: string }>>;
  /** False when the scan hit its deadline; a missing group then proves nothing. */
  complete: boolean;
  at: number;
}

interface ProcTableGetOptions {
  /** Bypass the cached table (an in-flight scan is still joined unless `startedAfter` excludes it). */
  fresh?: boolean;
  /** Join neither a cached table nor an in-flight scan that started at or before this time (`deps.now()` clock). */
  startedAfter?: number;
}

/** Read every `/proc/<pid>/stat` once, with bounded parallelism, into a pgrp index. */
async function scanProcTable(deps: ProcessInspectDeps): Promise<ProcTable | null> {
  let entries: string[];
  try {
    entries = await deps.readdir("/proc");
  } catch {
    return null;
  }
  const pids = entries.filter((name) => /^\d+$/.test(name));
  const byPgrp: ProcTable["byPgrp"] = new Map();
  const deadline = deps.now() + PROC_SCAN_DEADLINE_MS;
  let complete = true;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pids.length) {
      if (deps.now() > deadline) {
        complete = false;
        return;
      }
      const name = pids[next++]!;
      let statRaw: string;
      try {
        statRaw = await deps.readFile(`/proc/${name}/stat`, "utf8");
      } catch {
        continue; // exited between readdir and read
      }
      const parsed = parseLinuxProcStat(statRaw);
      if (!parsed) continue;
      const group = byPgrp.get(parsed.pgrp);
      const entry = { pid: Number(name), comm: parsed.comm };
      if (group) group.push(entry);
      else byPgrp.set(parsed.pgrp, [entry]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROC_SCAN_CONCURRENCY, pids.length) }, worker));
  return { byPgrp, complete, at: deps.now() };
}

/** Shares one in-flight / recent `/proc` scan between all callers. */
class ProcTableCache {
  private table: ProcTable | null = null;
  private tableStartedAt = -Infinity;
  private latestCompletedSeq = 0;
  private nextSeq = 0;
  private inflight: { seq: number; startedAt: number; promise: Promise<ProcTable | null> } | null = null;

  constructor(private readonly deps: ProcessInspectDeps) {}

  /**
   * A table at most `PROC_TABLE_TTL_MS` old, or a fresh scan when `fresh` (joining one already in flight) or
   * `startedAfter` (joining only a scan that started strictly after it) requires one.
   */
  get(options: ProcTableGetOptions = {}): Promise<ProcTable | null> {
    const { fresh = false, startedAfter } = options;
    if (
      !fresh &&
      this.table &&
      this.deps.now() - this.table.at <= PROC_TABLE_TTL_MS &&
      (startedAfter === undefined || this.tableStartedAt > startedAfter)
    ) {
      return Promise.resolve(this.table);
    }
    if (this.inflight && (startedAfter === undefined || this.inflight.startedAt > startedAfter)) {
      return this.inflight.promise;
    }
    const seq = ++this.nextSeq;
    const startedAt = this.deps.now();
    const promise = scanProcTable(this.deps).then(
      (table) => {
        if (seq > this.latestCompletedSeq) {
          this.latestCompletedSeq = seq;
          this.table = table;
          this.tableStartedAt = startedAt;
        }
        if (this.inflight?.seq === seq) this.inflight = null;
        return table;
      },
      () => {
        if (this.inflight?.seq === seq) this.inflight = null;
        return null;
      },
    );
    this.inflight = { seq, startedAt, promise };
    return promise;
  }
}

async function inspectLinux(
  seed: TmuxPaneSeed,
  deps: ProcessInspectDeps,
  cache: ProcTableCache,
  fresh: boolean,
): Promise<PaneProcessInfo | null> {
  if (!Number.isSafeInteger(seed.panePid) || seed.panePid <= 0) return null;
  let shellStatRaw: string;
  try {
    shellStatRaw = await deps.readFile(`/proc/${seed.panePid}/stat`, "utf8");
  } catch {
    return null;
  }
  const shellStat = parseLinuxProcStat(shellStatRaw);
  if (!shellStat) return null;

  // The foreground group id is always read live; try O(subtree) targeted probing first (always live,
  // preserving `{ fresh: true }` without touching cached tables or scanning unrelated host PIDs).
  const fgPgid = shellStat.tpgid > 0 ? shellStat.tpgid : shellStat.pgrp;
  if (fgPgid <= 0) return null;

  let members = await probeLinuxForegroundSubtree(seed.panePid, shellStat, fgPgid, deps);
  if (!members) {
    // A fresh read must not reuse a scan that started before the call, even one still in flight.
    let table = await cache.get(fresh ? { startedAfter: deps.now() } : {});
    if (table && !table.byPgrp.has(fgPgid)) {
      // The group may have started after the cached scan: rescan once before concluding anything.
      table = await cache.get({ fresh: true });
    }
    if (!table) return null;
    const tableMembers = table.byPgrp.get(fgPgid);
    // An incomplete scan can miss members (or the whole group): let the caller fall back to `ps`.
    if (!table.complete || !tableMembers) return null;
    members = tableMembers;
  }

  const fgProcesses = (
    await Promise.all(
      members.map(async ({ pid, comm }): Promise<PaneProcessInfoProcess | null> => {
        const [cmdlineRaw, cwd] = await Promise.all([
          deps.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => null),
          deps.readlink(`/proc/${pid}/cwd`).catch(() => null),
        ]);
        if (cmdlineRaw === null) return null; // exited since the scan
        const { argv, argv0, cmdline } = parseCmdline(cmdlineRaw);
        return { pid, name: comm, argv0, argv: argv.length > 0 ? argv : null, cmdline, cwd };
      }),
    )
  ).filter((proc): proc is PaneProcessInfoProcess => proc !== null);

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

function sortForeground(processes: PaneProcessInfoProcess[], fgPgid: number): PaneProcessInfoProcess[] {
  return [...processes].sort((a, b) => (a.pid === fgPgid ? -1 : b.pid === fgPgid ? 1 : a.pid - b.pid));
}

function lookupFromPsTable(seed: TmuxPaneSeed, table: PsTable): PaneProcessInfo | null {
  if (Number.isSafeInteger(seed.panePid) && seed.panePid > 0) {
    const shell = table.byPid.get(seed.panePid);
    if (shell) {
      const fgPgid = shell.tpgid > 0 ? shell.tpgid : shell.pgid;
      if (fgPgid > 0) {
        const members = table.byPgrp.get(fgPgid);
        if (members && members.length > 0) {
          return {
            pane_id: seed.paneId,
            shell_pid: seed.panePid,
            foreground_process_group_id: fgPgid,
            tty: seed.paneTty || null,
            foreground_processes: sortForeground(members.map((m) => m.process), fgPgid),
          };
        }
      }
    }
  }
  const ttyKey = seed.paneTty ? normalizePsTty(seed.paneTty) : null;
  if (!ttyKey) return null;
  const ttyMembers = table.byTty.get(ttyKey);
  if (!ttyMembers || ttyMembers.length === 0) return null;
  const fgPgid = ttyMembers[0]!.pgid;
  const fgProcesses = ttyMembers.filter((m) => m.pgid === fgPgid).map((m) => m.process);
  if (fgProcesses.length === 0) return null;
  return {
    pane_id: seed.paneId,
    shell_pid: seed.panePid > 0 ? seed.panePid : null,
    foreground_process_group_id: fgPgid,
    tty: seed.paneTty,
    foreground_processes: sortForeground(fgProcesses, fgPgid),
  };
}

async function inspectViaSharedPs(
  seed: TmuxPaneSeed,
  cache: PsTableCacheLike,
  freshAfter: number | null,
): Promise<PaneProcessInfo | null> {
  // `freshAfter`: the caller must not see a table (cached or in flight) that started before its call. A stale table
  // still lists an agent that has since exited and its shell's old `tpgid`, so the shell would pass for the agent.
  const first = await cache.get(freshAfter !== null ? { fresh: true, startedAfter: freshAfter } : {});
  if (!first.table) return null;
  // A cached table without this pane's shell predates the pane, so its tty index may describe a closed pane:
  // macOS reuses pty names at once (`ttys000`), and the table is shared by every client. Rescan instead.
  const predatesPane =
    first.fromCache && Number.isSafeInteger(seed.panePid) && seed.panePid > 0 && !first.table.byPid.has(seed.panePid);
  const found = predatesPane ? null : lookupFromPsTable(seed, first.table);
  if (found) return found;
  if (!first.fromCache) return null;
  // The pane's process may have started after the cached scan: rescan once before falling back.
  const refreshed = await cache.get({ fresh: true });
  return refreshed.table ? lookupFromPsTable(seed, refreshed.table) : null;
}

/** Parse `ps -ww -t <tty> -o pid=,pgid=,stat=,ucomm=,args=` output into foreground processes (stat containing `+`). */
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
      // `-ww`: never truncate `args` to `$COLUMNS` (procps and BSD ps both honor it even when piped); a cut-off
      // `--resume <id>` would otherwise still pass the session-id sanitizer and resolve the wrong session.
      // `ucomm` for the same reason as PS_TABLE_ARGS: a full macOS `comm` path may contain spaces.
      ["-ww", "-t", ttyArg, "-o", "pid=,pgid=,stat=,ucomm=,args="],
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
 * Create an inspector for the live foreground process group inside tmux panes.
 * On Linux each pane probes `/proc/<panePid>/stat` and its `/proc/<pid>/task/<tid>/children` subtree directly
 * (O(subtree size), always live, zero subprocesses), falling back to a shared `/proc` scan per
 * {@link PROC_TABLE_TTL_MS} when `task/<tid>/children` is unavailable/restricted or a foreground child was
 * reparented outside the pane subtree;
 * on macOS/BSD all panes share one `/bin/ps -axww` scan per {@link PROC_TABLE_TTL_MS}, falling back
 * to per-tty `/bin/ps -t <tty>` only when the shared scan fails or misses the pane.
 * Falls back to tmux's reported `pane_pid` + `pane_current_command` if process inspection is unavailable.
 * Pass `{ fresh: true }` on write paths: any shared table fallback is then never one scanned before the call.
 */
export function createTmuxProcessInspector(overrides: Partial<ProcessInspectDeps> = {}): TmuxProcessInspector {
  const deps: ProcessInspectDeps = { ...defaultDeps, ...overrides };
  const procCache = new ProcTableCache(deps);
  const psCache: PsTableCacheLike =
    overrides.psTableCache ??
    (overrides.execFile !== undefined || overrides.now !== undefined
      ? new PsTableCache({ execFile: deps.execFile, now: deps.now })
      : sharedPsTableCache);
  return async (seed, options = {}) => {
    const fresh = options.fresh === true;
    const detected =
      deps.platform === "linux"
        ? (await inspectLinux(seed, deps, procCache, fresh)) ?? (await inspectViaPs(seed, deps))
        : (await inspectViaSharedPs(seed, psCache, fresh ? deps.now() : null)) ?? (await inspectViaPs(seed, deps));
    if (detected && detected.foreground_processes.length > 0) return detected;
    return fallbackProcessInfo(seed);
  };
}

/**
 * One-shot inspection with its own private `ps` table, so it never reuses another client's scan from up to 500 ms
 * ago; prefer {@link createTmuxProcessInspector} for polling.
 */
export function inspectTmuxPaneProcess(
  seed: TmuxPaneSeed,
  overrides: Partial<ProcessInspectDeps> = {},
): Promise<PaneProcessInfo> {
  const psTableCache =
    overrides.psTableCache ??
    new PsTableCache({ execFile: overrides.execFile ?? defaultDeps.execFile, now: overrides.now ?? defaultDeps.now });
  return createTmuxProcessInspector({ ...overrides, psTableCache })(seed);
}

const fallbackProcessInfos = new WeakSet<PaneProcessInfo>();

/**
 * Returns `true` when `info` was synthesized by {@link fallbackProcessInfo} after OS process inspection failed.
 * Callers gating automated writes must treat such synthesized info as unknown rather than a verified idle shell.
 */
export function isFallbackProcessInfo(info: PaneProcessInfo): boolean {
  return fallbackProcessInfos.has(info);
}

/** Conservative fallback when OS process inspection is restricted: report pane_pid + pane_current_command. */
function fallbackProcessInfo(seed: TmuxPaneSeed): PaneProcessInfo {
  const fallbackPid = Number.isSafeInteger(seed.panePid) && seed.panePid > 0 ? seed.panePid : null;
  const cmd = seed.paneCurrentCommand.trim();
  const info: PaneProcessInfo = {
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
  fallbackProcessInfos.add(info);
  return info;
}
