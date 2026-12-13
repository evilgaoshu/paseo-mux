import { readdir, readFile } from "node:fs/promises";
import type { BlockingSubprocess } from "../../shared/rpc.js";
import { findLongestRunningDescendant, isZombieStat, MAX_DESCENDANT_NODES } from "./blocking-subprocess-tree.js";
import { monotonicNow, sharedPsTableCache, type PsProcessNode, type PsTableCacheLike } from "./ps-table-cache.js";

const LINUX_PROC_DEADLINE_MS = 2000;
const LINUX_PROC_CONCURRENCY = 64;
const DEFAULT_LINUX_CLK_TCK = 100;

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
