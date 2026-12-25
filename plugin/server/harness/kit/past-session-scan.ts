import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { firstMeaningfulLine } from "../../activity.js";

/** Longest title or prompt excerpt the picker gets. */
const TITLE_MAX_CHARS = 120;

export interface ScanLimits {
  /** Session files opened. */
  readonly files: number;
  readonly bytes: number;
  readonly ms: number;
  /** Directory entries looked at. */
  readonly entries: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = { files: 400, bytes: 48 * 1024 * 1024, ms: 3000, entries: 5000 };

/** Shared limits for one listing. Once any is used up, `take*` refuses and `exhausted` stays true. */
export class ScanBudget {
  exhausted = false;
  private files = 0;
  private bytes = 0;
  private entries = 0;
  private readonly deadline: number;

  constructor(
    private readonly limits: ScanLimits = DEFAULT_SCAN_LIMITS,
    private readonly signal?: AbortSignal,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.deadline = now() + limits.ms;
  }

  private allow(ok: boolean): boolean {
    this.signal?.throwIfAborted();
    if (!ok || this.now() >= this.deadline) this.exhausted = true;
    return !this.exhausted;
  }

  takeEntry(): boolean { return this.allow(++this.entries <= this.limits.entries); }
  takeFile(): boolean { return this.allow(++this.files <= this.limits.files); }
  takeBytes(count: number): boolean { return this.allow((this.bytes += count) <= this.limits.bytes); }
}

/** Entry names of `dir`; none when it can't be read. */
export async function listNames(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

export interface SessionFile<T> {
  readonly path: string;
  readonly mtimeMs: number;
  readonly data: T;
}

/** The regular files among `candidates` (links are skipped), most recently written first. */
export async function newestFiles<T>(
  candidates: readonly { path: string; data: T }[],
  budget: ScanBudget,
): Promise<SessionFile<T>[]> {
  const files: SessionFile<T>[] = [];
  const BATCH = 32;
  for (let i = 0; i < candidates.length; i += BATCH) {
    const batch = candidates.slice(i, i + BATCH).filter(() => budget.takeEntry());
    const stats = await Promise.all(batch.map(({ path }) => lstat(path).catch(() => null)));
    stats.forEach((stat, index) => {
      if (stat?.isFile()) files.push({ ...batch[index]!, mtimeMs: stat.mtimeMs });
    });
    if (budget.exhausted) break;
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export interface FileEdges {
  /** Complete lines from the start of the file. */
  readonly head: string[];
  /** Complete lines from the end of the file that are not in `head`. */
  readonly tail: string[];
}

/** Read at most `headBytes` from the start and `tailBytes` from the end of a regular file. Null when it can't be read. */
export async function readFileEdges(path: string, budget: ScanBudget, headBytes: number, tailBytes = 0): Promise<FileEdges | null> {
  if (!budget.takeFile()) return null;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    const read = async (from: number, length: number): Promise<string> => {
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await file.read(bytes, 0, length, from);
      return bytes.toString("utf8", 0, bytesRead);
    };
    const headLength = Math.min(stat.size, headBytes);
    const tailStart = Math.max(headLength, stat.size - tailBytes);
    if (!budget.takeBytes(headLength + stat.size - tailStart)) return null;
    const head = (await read(0, headLength)).split("\n");
    // The last piece is a cut-off line unless the whole file was read.
    if (headLength < stat.size) head.pop();
    const tail = tailStart < stat.size ? (await read(tailStart, stat.size - tailStart)).split("\n").slice(1) : [];
    return { head: head.filter((line) => line.trim()), tail: tail.filter((line) => line.trim()) };
  } catch {
    return null;
  } finally {
    await file.close().catch(() => undefined);
  }
}

export function parseObject(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The start of a prompt or title as one clean line for the picker. */
export function pickerTitle(text: unknown): string | null {
  return firstMeaningfulLine(text, TITLE_MAX_CHARS);
}

/** Tells whether a recorded folder is `cwd`, whether it was recorded by its real path or through a link. */
export async function folderMatcher(cwd: string): Promise<(recorded: unknown) => boolean> {
  const wanted = new Set([resolve(cwd), await realpath(cwd).catch(() => resolve(cwd))]);
  return (recorded) => typeof recorded === "string" && recorded !== "" && wanted.has(resolve(recorded));
}

/** Whether two directories are the same, also through links. A missing one is compared by name. */
export async function isSameDirectory(a: string, b: string): Promise<boolean> {
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  return (await real(a)) === (await real(b));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Only a full lower-case UUID. CLIs read any other text as a name, a search or an id prefix. */
export function isUuidSessionId(value: string): boolean {
  return UUID_RE.test(value);
}
