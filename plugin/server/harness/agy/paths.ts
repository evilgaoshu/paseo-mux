import { execFile } from "node:child_process";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { SessionRefUnreadableError } from "../../backend/agent-probes.js";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { ancestorConfinedToRoots, confinedRegularSessionPath, lexicallyInside } from "../../activity.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { observability } from "../../observability.js";
import type { HarnessHostContext } from "../types.js";

const sessionRefLog = createLogger("session-ref");
const LSOF_LOG_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;

const execFileAsync = promisify(execFile);
const LSOF_PATH = "/usr/sbin/lsof";
const LSOF_TIMEOUT_MS = 2000;

/** TTL (ms) for caching macOS `lsof` open-file lock hits per PID (avoids spawning `lsof` on every poll). */
export const AGY_LSOF_CACHE_TTL_MS = 10_000;
/** Shorter TTL (ms) when macOS `lsof` fails or no matching presence lock is open yet (e.g. fresh launch). */
export const AGY_LSOF_MISS_TTL_MS = 2_000;
/** Maximum number of PIDs retained in {@link AgyLsofCache}. */
export const AGY_LSOF_CACHE_MAX_ENTRIES = 256;

const monotonicNow = (): number => performance.now();

/** Maximum transcript path length accepted from an external source. */
const MAX_PATH_LENGTH = 4096;

/**
 * Safe Antigravity conversation ID: UUIDs or opaque alphanumeric IDs without slashes,
 * `..`, leading `-` (CLI flag injection), whitespace, or control characters.
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const TRANSCRIPT_FULL = "transcript_full.jsonl";
const TRANSCRIPT_COMPACT = "transcript.jsonl";

export type AgyPathContext = Partial<HarnessHostContext>;

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

/** Root data directory for Antigravity CLI (`$AGY_DATA_DIR` or `~/.gemini/antigravity-cli`). */
export function agyDataDir(ctx: AgyPathContext = {}): string {
  const home = ctx.home ?? homedir();
  const env = ctx.env ?? process.env;
  const configured = env.AGY_DATA_DIR?.trim();
  if (configured) return resolve(expandHome(configured, home));
  return join(home, ".gemini", "antigravity-cli");
}

/** Root directory holding Antigravity per-conversation brain directories. */
export function agyBrainRoot(ctx: AgyPathContext = {}): string {
  return join(agyDataDir(ctx), "brain");
}

/**
 * Directories under which Antigravity JSONL transcripts may reside.
 * Includes both `$AGY_DATA_DIR/brain` (when set) and the default `~/.gemini/antigravity-cli/brain`
 * so a daemon/pane env mismatch does not falsely reject default-location sessions.
 */
export function agySessionRoots(ctx: AgyPathContext = {}): string[] {
  const primary = agyBrainRoot(ctx);
  const home = ctx.home ?? homedir();
  const fallback = join(home, ".gemini", "antigravity-cli", "brain");
  return primary === fallback ? [primary] : [primary, fallback];
}

/** Validate an Antigravity conversation ID against path traversal and CLI flag injection. */
export function sanitizeAgySessionId(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return null;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return null;
  if (!SAFE_SESSION_ID.test(trimmed)) return null;
  return trimmed;
}

/** Normalize a direct `.jsonl` path supplied via `AgentSessionRef { kind: "path" }`, rejecting `..` segments. */
export function normalizeAgyTranscriptPath(value: string): string | null {
  if (!value || value.length > MAX_PATH_LENGTH || value.includes("\0") || !isAbsolute(value)) return null;
  if (value.split(/[\\/]/).includes("..") || !value.endsWith(".jsonl")) return null;
  return normalize(value);
}

/**
 * Deterministic candidate transcript paths for an Antigravity conversation ID:
 * - `full`:    `<brain>/<id>/.system_generated/logs/transcript_full.jsonl` (untruncated, typed args)
 * - `compact`: `<brain>/<id>/.system_generated/logs/transcript.jsonl` (fallback)
 */
export function agyTranscriptCandidates(
  conversationId: string,
  ctx: AgyPathContext = {},
): { id: string; full: string; compact: string } | null {
  const id = sanitizeAgySessionId(conversationId);
  if (!id) return null;
  const root = resolve(agyBrainRoot(ctx));
  const logsDir = resolve(root, id, ".system_generated", "logs");
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (!logsDir.startsWith(prefix)) return null;
  return {
    id,
    full: join(logsDir, TRANSCRIPT_FULL),
    compact: join(logsDir, TRANSCRIPT_COMPACT),
  };
}

/** Extract a safe conversation ID from a brain transcript path, if it matches the standard layout. */
export function extractAgyConversationIdFromPath(path: string): string | null {
  const normal = normalizeAgyTranscriptPath(path);
  if (!normal) return null;
  const parts = normal.split(sep);
  const len = parts.length;
  if (len < 4) return null;
  const file = parts[len - 1];
  if (file !== TRANSCRIPT_FULL && file !== TRANSCRIPT_COMPACT) return null;
  if (parts[len - 2] !== "logs" || parts[len - 3] !== ".system_generated") return null;
  return sanitizeAgySessionId(parts[len - 4] ?? "");
}

async function isRegularFile(path: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve an `AgentSessionRef` (id or path) to an Antigravity JSONL transcript path.
 * Always prefers `transcript_full.jsonl` over `transcript.jsonl` when present.
 * Rejects symlinks via `lstat`.
 *
 * When `requireExists` is `true`, returns `null` until a regular transcript file exists on disk
 * (used by lazy `openJsonlTranscript({ resolvePath })` polling and overview `resolveSessionFile`).
 */
export async function resolveAgyTranscriptPath(
  ref: AgentSessionRef | null,
  ctx: AgyPathContext = {},
  options: { requireExists?: boolean; signal?: AbortSignal } = {},
): Promise<string | null> {
  options.signal?.throwIfAborted();
  if (!ref) return null;

  if (ref.kind === "path") {
    const normalized = normalizeAgyTranscriptPath(ref.value);
    if (!normalized) return null;
    const roots = agySessionRoots(ctx);
    const lexical = lexicallyInside(normalized, roots);
    if (!lexical) return null;
    if (basename(lexical) === TRANSCRIPT_COMPACT) {
      const siblingFull = join(dirname(lexical), TRANSCRIPT_FULL);
      const confinedFull = await confinedRegularSessionPath(siblingFull, roots);
      options.signal?.throwIfAborted();
      if (confinedFull) return confinedFull;
    }
    const confined = await confinedRegularSessionPath(lexical, roots);
    options.signal?.throwIfAborted();
    if (confined) return confined;
    if (!options.requireExists) {
      const missingLeaf = await lstat(lexical).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      );
      options.signal?.throwIfAborted();
      if (missingLeaf && (await ancestorConfinedToRoots(lexical, roots))) return lexical;
    }
    return null;
  }

  const candidates = agyTranscriptCandidates(ref.value, ctx);
  if (!candidates) return null;
  if (await isRegularFile(candidates.full, options.signal)) return candidates.full;
  if (await isRegularFile(candidates.compact, options.signal)) return candidates.compact;
  return options.requireExists ? null : candidates.full;
}

/** Extract open file paths from `lsof -nP -Fn -p <pid>` output (`n<path>` lines). */
export function parseLsofNameLines(stdout: string): string[] {
  const paths: string[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length > 1 && line.startsWith("n")) {
      paths.push(line.slice(1));
    }
  }
  return paths;
}

function classifyLsofError(err: unknown): { reason: "lsof_timeout" | "lsof_error"; errno: string } {
  if (err && typeof err === "object") {
    const rec = err as { killed?: unknown; signal?: unknown; code?: unknown };
    if (rec.killed === true || rec.signal === "SIGTERM" || rec.code === "ETIMEDOUT") {
      return { reason: "lsof_timeout", errno: rec.code === "ETIMEDOUT" ? "ETIMEDOUT" : "SIGTERM" };
    }
    if (typeof rec.code === "number" && Number.isSafeInteger(rec.code)) {
      return { reason: "lsof_error", errno: `exit_${rec.code}` };
    }
  }
  return { reason: "lsof_error", errno: extractErrorCode(err) };
}

async function listOpenFilesLinux(pid: number, procRoot: string): Promise<string[] | null> {
  const fdDir = join(procRoot, String(pid), "fd");
  let entries: string[];
  try {
    entries = await readdir(fdDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    const errno = extractErrorCode(err);
    sessionRefLog.debug(
      "proc_fd_unreadable",
      { adapter: "agy", pid, errno },
      { key: `proc_fd:agy:${pid}:${errno}`, ...LSOF_LOG_RATE_LIMIT },
    );
    return null;
  }
  const targets: string[] = [];
  for (const entry of entries) {
    try {
      targets.push(await readlink(join(fdDir, entry)));
    } catch {
      continue;
    }
  }
  return targets;
}

export type AgyLsofRunner = (pid: number) => Promise<{ stdout: string }>;

const defaultAgyLsofRunner: AgyLsofRunner = (pid) =>
  execFileAsync(LSOF_PATH, ["-nP", "-Fn", "-p", String(pid)], {
    encoding: "utf8",
    timeout: LSOF_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  });

export async function execLsofDarwin(
  pid: number,
  runLsof: AgyLsofRunner = defaultAgyLsofRunner,
): Promise<string[] | null> {
  try {
    const { stdout } = await runLsof(pid);
    return parseLsofNameLines(stdout);
  } catch (err) {
    const { reason, errno } = classifyLsofError(err);
    observability.recordSessionRefMiss(reason);
    sessionRefLog.warn(
      "lsof_failed",
      { adapter: "agy", pid, reason, errno },
      { key: `lsof:agy:${pid}:${reason}:${errno}`, ...LSOF_LOG_RATE_LIMIT },
    );
    return null;
  }
}

export interface AgyLsofCacheOptions {
  /** TTL (ms) for a PID with a matching presence lock (default {@link AGY_LSOF_CACHE_TTL_MS}). */
  ttlMs?: number;
  /** Shorter TTL (ms) when `lsof` fails or finds no matching presence lock yet (default {@link AGY_LSOF_MISS_TTL_MS}). */
  missTtlMs?: number;
  /** Maximum number of cached PID entries (default {@link AGY_LSOF_CACHE_MAX_ENTRIES}). */
  maxEntries?: number;
  /** Injectable open-file lister (for tests). Defaults to `/usr/sbin/lsof`. */
  listOpenFiles?: (pid: number) => Promise<string[] | null>;
  /** Monotonic clock in ms (for tests). Defaults to `performance.now`. */
  now?: () => number;
}

interface AgyLsofCacheEntry {
  seq: number;
  lockPaths: string[] | null;
  expiresAt: number;
}

function filterLiveLockPaths(targets: string[] | null): string[] | null {
  if (targets === null) return null;
  return targets.filter((target) => Boolean(target) && !target.endsWith(" (deleted)") && target.endsWith(".lock"));
}

function hasMatchingLockPrefix(lockPaths: readonly string[], prefixes?: readonly string[]): boolean {
  if (lockPaths.length === 0) return false;
  if (!prefixes || prefixes.length === 0) return true;
  return lockPaths.some((target) => {
    const norm = normalize(target);
    return prefixes.some((prefix) => norm.startsWith(prefix));
  });
}

/**
 * Bounded short-TTL + single-flight cache for macOS `/usr/sbin/lsof` PID open-file queries.
 * Retains only non-deleted `.lock` paths per PID so memory stays minimal and repeated snapshots
 * do not fork `lsof` on every poll cycle.
 */
export class AgyLsofCache {
  private readonly ttlMs: number;
  private readonly missTtlMs: number;
  private readonly maxEntries: number;
  private readonly listOpenFiles: (pid: number) => Promise<string[] | null>;
  private readonly now: () => number;
  private readonly entries = new Map<number, AgyLsofCacheEntry>();
  private readonly inflight = new Map<number, { seq: number; promise: Promise<string[] | null> }>();
  private generation = 0;
  private nextSeq = 0;

  constructor(options: AgyLsofCacheOptions = {}) {
    this.ttlMs = Math.max(0, options.ttlMs ?? AGY_LSOF_CACHE_TTL_MS);
    this.missTtlMs = Math.max(0, options.missTtlMs ?? AGY_LSOF_MISS_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? AGY_LSOF_CACHE_MAX_ENTRIES);
    this.listOpenFiles = options.listOpenFiles ?? execLsofDarwin;
    this.now = options.now ?? monotonicNow;
  }

  /** Number of PIDs currently held in the cache. */
  get size(): number {
    return this.entries.size;
  }

  /** Clear all cached entries and prevent in-flight lookups from repopulating stale results. */
  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.inflight.clear();
  }

  /** Invalidate a single PID entry. */
  delete(pid: number): void {
    this.entries.delete(pid);
  }

  private evictIfNeeded(now: number): void {
    if (this.entries.size <= this.maxEntries) return;
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAt) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get(pid: number, options: { fresh?: boolean; prefixes?: readonly string[] } = {}): Promise<string[] | null> {
    const fresh = options.fresh === true;
    const now = this.now();
    if (!fresh) {
      const cached = this.entries.get(pid);
      if (cached) {
        if (now < cached.expiresAt) {
          this.entries.delete(pid);
          this.entries.set(pid, cached);
          return Promise.resolve(cached.lockPaths);
        }
        this.entries.delete(pid);
      }
      const pending = this.inflight.get(pid);
      if (pending) return pending.promise;
    }

    const gen = this.generation;
    const seq = ++this.nextSeq;
    const promise = Promise.resolve()
      .then(() => this.listOpenFiles(pid))
      .then(
        (rawTargets) => filterLiveLockPaths(rawTargets),
        () => null,
      )
      .then((lockPaths) => {
        if (gen === this.generation) {
          const prev = this.entries.get(pid);
          if (!prev || seq > prev.seq) {
            const completedAt = this.now();
            const isHit = lockPaths !== null && hasMatchingLockPrefix(lockPaths, options.prefixes);
            const ttl = isHit ? this.ttlMs : this.missTtlMs;
            if (ttl > 0) {
              this.entries.delete(pid);
              this.entries.set(pid, { seq, lockPaths, expiresAt: completedAt + ttl });
              this.evictIfNeeded(completedAt);
            } else {
              this.entries.delete(pid);
            }
          }
        }
        if (this.inflight.get(pid)?.seq === seq) {
          this.inflight.delete(pid);
        }
        return lockPaths;
      });
    this.inflight.set(pid, { seq, promise });
    return promise;
  }
}

/** Shared macOS `lsof` cache used by {@link readAgyPidSessionId}. */
export const sharedAgyLsofCache = new AgyLsofCache();

/** Clear the process-wide macOS `agy` `lsof` cache (intended for tests and explicit resets). */
export function clearAgyLsofCache(): void {
  sharedAgyLsofCache.clear();
}

type AgyPidContext = AgyPathContext & {
  procRoot?: string;
  platform?: NodeJS.Platform;
  listOpenFiles?: (pid: number) => Promise<string[] | null>;
  /** Bypass the macOS `lsof` cache and force a fresh lookup. */
  fresh?: boolean;
  /** Injectable macOS `lsof` cache instance (for deterministic tests). */
  lsofCache?: AgyLsofCache;
};

/** Every conversation whose presence lock `pid` holds, as id -> lock path. Throws when its open files can't be read. */
async function heldAgyPresenceLocks(pid: number, ctx: AgyPidContext): Promise<Map<string, string>> {
  const presenceDir = join(resolve(agyDataDir(ctx)), "presence");
  const realPresenceDir = await realpath(presenceDir).catch(() => null);
  const prefixes = [presenceDir.endsWith(sep) ? presenceDir : presenceDir + sep];
  if (realPresenceDir && realPresenceDir !== presenceDir) {
    prefixes.push(realPresenceDir.endsWith(sep) ? realPresenceDir : realPresenceDir + sep);
  }

  const platform = ctx.platform ?? process.platform;
  const targets = ctx.listOpenFiles
    ? await ctx.listOpenFiles(pid)
    : ctx.procRoot
      ? await listOpenFilesLinux(pid, ctx.procRoot)
      : platform === "darwin"
        ? await (ctx.lsofCache ?? sharedAgyLsofCache).get(pid, { fresh: ctx.fresh, prefixes })
        : await listOpenFilesLinux(pid, "/proc");
  if (!targets) throw new SessionRefUnreadableError("open files");

  const found = new Map<string, string>();
  for (const target of targets) {
    if (!target || target.endsWith(" (deleted)")) continue;
    const normTarget = normalize(target);
    const matchedPrefix = prefixes.find((prefix) => normTarget.startsWith(prefix));
    if (!matchedPrefix) continue;

    const rel = normTarget.slice(matchedPrefix.length);
    if (!rel || rel.includes("/") || rel.includes("\\") || !rel.endsWith(".lock")) continue;

    const id = sanitizeAgySessionId(rel.slice(0, -".lock".length));
    if (!id || found.has(id)) continue;
    found.set(id, normTarget);
  }

  return found;
}

/** Ids of every conversation `pid` has open, by its presence locks. Throws {@link SessionRefUnreadableError} when unreadable. */
export async function readAgyPidSessionIds(pid: number, ctx: AgyPidContext = {}): Promise<string[]> {
  return [...(await heldAgyPresenceLocks(pid, ctx)).keys()];
}

/**
 * Resolve an active Antigravity CLI conversation ID directly from a live process's open
 * lock file descriptors (`<agyDataDir>/presence/<id>.lock`):
 * - Linux (or explicit `procRoot`): reads `/proc/<pid>/fd/*` symlinks
 * - macOS (`darwin`): queries `/usr/sbin/lsof -nP -Fn -p <pid>`
 *
 * Zero-hook, PID-exact fallback: works on turn 1 even for plain-text turns with zero tool
 * invocations (where `PreInvocation` hooks never fire). Throws {@link SessionRefUnreadableError} when
 * open-file inspection is unsupported or unreadable.
 */
export async function readAgyPidSessionId(
  pid: number,
  ctx: AgyPidContext = {},
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const found = await heldAgyPresenceLocks(pid, ctx);
  if (found.size === 0) return null;
  if (found.size === 1) return found.keys().next().value ?? null;

  let bestId: string | null = null;
  let bestMtime = -1;
  for (const [id, lockPath] of found) {
    let mtime = 0;
    const transcriptPath = await resolveAgyTranscriptPath({ kind: "id", value: id }, ctx, { requireExists: true }).catch(
      () => null,
    );
    if (transcriptPath) {
      mtime = await lstat(transcriptPath).then((s) => s.mtimeMs).catch(() => 0);
    }
    if (mtime <= 0) {
      mtime = await lstat(lockPath).then((s) => s.mtimeMs).catch(() => 0);
    }
    if (mtime > bestMtime) {
      bestMtime = mtime;
      bestId = id;
    }
  }
  return bestId;
}
