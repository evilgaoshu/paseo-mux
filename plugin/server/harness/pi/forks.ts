import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LruCache } from "../../lru.js";
import type { NativeFork } from "../types.js";
import {
  inPiForkRoot,
  isOfficialPiRef,
  normalizePiSessionPath,
  piAgentDir,
  piScanBudget,
  piSessionDir,
  readPiHeader,
  safePathState,
  scanPiFiles,
  type PiPathContext,
  type PiSessionRef,
  type ResolvedPiSession,
} from "./session-path.js";

export interface PiForkContext extends PiPathContext {
  /** Session references from the same pinned backend daemon, if available. */
  officialRefs?: readonly PiSessionRef[];
}

/** The two header fields fork detection needs. */
export interface PiForkHeader {
  id: string;
  parentSession?: string;
}

export interface PiForkStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mtime: Date;
  isFile(): boolean;
  isDirectory(): boolean;
}

export interface PiForkScanDeps {
  /** `lstat` (no symlink follow) with bigint times. */
  lstat(path: string): Promise<PiForkStat>;
  /** Directory safety as `scanPiFiles` checks it: a real, non-symlinked directory (or missing). */
  pathState(path: string): Promise<"present" | "missing" | "unsafe">;
  /** Full listing of a directory's `.jsonl` files (`scanPiFiles` without descending). */
  list(dir: string, check: () => void): Promise<string[]>;
  readHeader(path: string): Promise<PiForkHeader | undefined>;
  now(): number;
}

/** Bounds: one header per sibling session file, one listing per watched session directory. */
export const MAX_CACHED_PI_FORK_HEADERS = 4096;
export const MAX_CACHED_PI_FORK_DIRS = 64;
/** Like the transcript readers' racy-clean rule: a stat this close to now may not reflect a same-tick change. */
const RACY_MS = 2000;

const defaultDeps: PiForkScanDeps = {
  lstat: (path) => lstat(path, { bigint: true }),
  pathState: (path) => safePathState(path, "directory"),
  async list(dir, check) {
    const files: string[] = [];
    for await (const path of scanPiFiles(dir, false, check)) files.push(path);
    return files;
  },
  readHeader: readPiHeader,
  now: () => Date.now(),
};

/**
 * Remembers what the 30s fork scan learned about a session directory, so an unchanged directory costs one `lstat` per
 * file instead of an `opendir` plus a safe open, `realpath` and header read per sibling session.
 *
 * - The directory listing is reused while the directory's `(dev, ino, size, mtime, ctime)` is unchanged: any create,
 *   delete or rename inside it moves the directory mtime. Its safety (a real, non-symlinked directory) is still checked
 *   on every scan.
 * - Each file's header fields are reused while the file's `(dev, ino, size, mtime, ctime)` is unchanged; any rewrite or
 *   replacement re-reads it. The live `lstat` (no symlink follow) must still report a regular file.
 * - A stat within {@link RACY_MS} of now is never cached, so a same-tick change cannot hide behind an equal mtime.
 *
 * Only header fields and listings are cached; whether a session file exists is always decided by the live `lstat`.
 */
export class PiForkScanCache {
  private readonly headers = new LruCache<string, { key: string; header: PiForkHeader | undefined }>(MAX_CACHED_PI_FORK_HEADERS);
  private readonly dirs = new LruCache<string, { key: string; files: readonly string[] }>(MAX_CACHED_PI_FORK_DIRS);
  private readonly deps: PiForkScanDeps;

  constructor(deps: Partial<PiForkScanDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps };
  }

  private statKey(st: PiForkStat): string | undefined {
    if (this.deps.now() - st.mtime.getTime() < RACY_MS) return undefined;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  }

  async listJsonl(dir: string, check: () => void): Promise<readonly string[]> {
    check();
    const state = await this.deps.pathState(dir);
    if (state === "missing") {
      this.dirs.delete(dir);
      return [];
    }
    if (state === "unsafe") throw new Error("Unsafe Pi session root");
    const st = await this.deps.lstat(dir).catch(() => undefined);
    const key = st?.isDirectory() ? this.statKey(st) : undefined;
    const cached = this.dirs.get(dir);
    if (key !== undefined && cached?.key === key) return cached.files;
    // Stat before listing: an entry added meanwhile moves the mtime past `key`, so the next scan lists again.
    const files = await this.deps.list(dir, check);
    if (key !== undefined) this.dirs.set(dir, { key, files });
    else this.dirs.delete(dir);
    return files;
  }

  async header(path: string): Promise<PiForkHeader | undefined> {
    const st = await this.deps.lstat(path).catch(() => undefined);
    if (!st?.isFile()) {
      this.headers.delete(path);
      return undefined;
    }
    const key = this.statKey(st);
    const cached = this.headers.get(path);
    if (key !== undefined && cached?.key === key) return cached.header;
    // Stat before reading: a rewrite meanwhile moves the stat past `key`, so the next scan reads it again.
    const full = await this.deps.readHeader(path);
    const header = full
      ? { id: full.id, ...(full.parentSession !== undefined ? { parentSession: full.parentSession } : {}) }
      : undefined;
    if (key !== undefined) this.headers.set(path, { key, header });
    else this.headers.delete(path);
    return header;
  }
}

const sharedScanCache = new PiForkScanCache();

export async function findPiForks(
  locator: ResolvedPiSession,
  signal?: AbortSignal,
  context?: PiForkContext,
  cache: PiForkScanCache = sharedScanCache,
): Promise<NativeFork[]> {
  const parent = normalizePiSessionPath(locator.path);
  if (!parent) return [];
  try {
    const check = piScanBudget(signal ?? context?.signal);
    check();
    // Our own header is always read in full: it pins the session id the scan compares against.
    const parentHeader = await readPiHeader(parent);
    if (!parentHeader || (locator.expectedSessionId && parentHeader.id !== locator.expectedSessionId)) return [];
    const siblings = dirname(parent);
    const roots = context ? [siblings, await piSessionDir(context)] : [siblings];
    const profileRoot = context ? join(piAgentDir(context), "sessions") : undefined;
    const visited = new Set([parent]);
    const matches: NativeFork[] = [];

    function consider(path: string, header: PiForkHeader | undefined) {
      if (!header?.parentSession || header.id === parentHeader?.id || normalizePiSessionPath(header.parentSession) !== parent) return;
      matches.push({ path, sessionId: header.id });
    }

    // Siblings are listed from the verified session directory, so their headers may come from the scan cache.
    for (const path of await cache.listJsonl(siblings, check)) {
      check();
      if (visited.has(path)) continue;
      visited.add(path);
      consider(path, await cache.header(path));
    }
    // Backend-reported paths in other roots are few; they keep the full safe-path read.
    for (const ref of context?.officialRefs ?? []) {
      check();
      if (ref.kind !== "path" || !isOfficialPiRef(ref)) continue;
      const path = normalizePiSessionPath(ref.value);
      if (!path || !inPiForkRoot(path, roots, profileRoot) || visited.has(path)) continue;
      visited.add(path);
      consider(path, await readPiHeader(path));
    }
    check();
    return matches.sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    return [];
  }
}
