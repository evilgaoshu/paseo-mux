import { execFile } from "node:child_process";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { SessionRefUnreadableError } from "../../backend/agent-probes.js";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { confinedRegularSessionPath } from "../../activity.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { LruCache } from "../../lru.js";
import { observability } from "../../observability.js";
import type { HarnessHostContext } from "../types.js";

const sessionRefLog = createLogger("session-ref");
const LSOF_LOG_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;
const log = createLogger("transcript");

const execFileAsync = promisify(execFile);
const LSOF_PATH = "/usr/sbin/lsof";
const LSOF_TIMEOUT_MS = 2000;
const SAFE_CODEX_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
const YEAR_DIR = /^\d{4}$/;
const TWO_DIGIT_DIR = /^\d{2}$/;
const ROLLOUT_TIMESTAMP_ID_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d+)?Z?-(.+)$/;
const ROLLOUT_UUID_SUFFIX_RE = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MAX_SCANNED_DIRS = 400;
/** Bound on remembered `(CODEX_HOME, session id) -> rollout path` hits; one entry per recently resolved session. */
export const MAX_CACHED_ROLLOUT_PATHS = 256;

/**
 * Last full-scan hit per `(CODEX_HOME, session id)`. Only spares the up-to-400-directory walk: every hit is re-verified
 * as a regular file with `lstat` (no symlinks) before use, and a missing or replaced path falls back to the full scan.
 * Codex appends a resumed session to its existing rollout and an archived one moves (so its old path disappears), so a
 * still-present cached rollout is the file the scan would return.
 */
const rolloutPathCache = new LruCache<string, string>(MAX_CACHED_ROLLOUT_PATHS);

/** Tests: forget remembered rollout paths. */
export function clearCodexRolloutPathCache(): void {
  rolloutPathCache.clear();
}

export type CodexPathContext = Partial<HarnessHostContext> & {
  cwd?: string;
  signal?: AbortSignal;
};

/** Resolve the Codex home directory (`$CODEX_HOME`, else `~/.codex`). */
export function codexHome(ctx?: CodexPathContext): string {
  const env = ctx?.env ?? process.env;
  const home = ctx?.home ?? homedir();
  const configured = env.CODEX_HOME?.trim();
  if (configured) {
    if (configured === "~") return home;
    if (configured.startsWith("~/") || configured.startsWith("~\\")) return resolve(home, configured.slice(2));
    return resolve(configured);
  }
  return join(home, ".codex");
}

/**
 * Directories under which Codex rollout JSONL files may reside.
 * Includes both `$CODEX_HOME` (when set) and the default `~/.codex` roots so a daemon/pane env
 * mismatch does not falsely reject default-location sessions.
 */
export function codexSessionRoots(ctx?: CodexPathContext): string[] {
  const base = codexHome(ctx);
  const home = ctx?.home ?? homedir();
  const defaultBase = join(home, ".codex");
  const roots = [join(base, "sessions"), join(base, "archived_sessions")];
  if (base !== defaultBase) {
    roots.push(join(defaultBase, "sessions"), join(defaultBase, "archived_sessions"));
  }
  return roots;
}

/** Reject empty IDs, leading flags, control chars, path separators, and traversal segments. */
export function isSafeCodexSessionId(id: string): boolean {
  return SAFE_CODEX_ID.test(id) && !id.includes("..");
}

/** Normalize an explicit path ref: must be absolute, `.jsonl`, and free of NUL/control chars or `..` segments. */
export function normalizeCodexPath(value: string): string | null {
  if (!value || value.length > 4096 || value.includes("\0") || /[\x00-\x1f\x7f]/.test(value)) return null;
  if (!isAbsolute(value) || value.split(/[\\/]/).includes("..") || !value.endsWith(".jsonl")) return null;
  return normalize(value);
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

function matchesRolloutName(filename: string, sessionId: string): boolean {
  return filename.endsWith(`-${sessionId}.jsonl`) || filename === `${sessionId}.jsonl`;
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    const errno = extractErrorCode(err);
    if (errno !== "ENOENT") {
      log.debug("transcript_scan_error", { adapter: "codex", errno }, { key: `codex:scan_error:${errno}` });
    }
    return [];
  }
}

async function findMatchingFileInDir(dir: string, sessionId: string): Promise<string | null> {
  const entries = await safeReaddir(dir);
  const matches = entries.filter((name) => matchesRolloutName(name, sessionId));
  if (!matches.length) return null;
  // ISO timestamp prefix (`rollout-YYYY-MM-DDTHH-MM-SS-<id>.jsonl`) sorts newest-first in reverse lexicographical order.
  matches.sort((a, b) => b.localeCompare(a));
  for (const name of matches) {
    const candidate = join(dir, name);
    if (await isRegularFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Locate the rollout JSONL file for `sessionId`:
 * 1. `${CODEX_HOME}/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` (newest-first, bounded)
 * 2. `${CODEX_HOME}/sessions/rollout-*-<id>.jsonl` (flat fallback)
 * 3. `${CODEX_HOME}/archived_sessions/rollout-*-<id>.jsonl`
 */
export async function findCodexRolloutFile(
  sessionId: string,
  ctx?: CodexPathContext,
  signal?: AbortSignal,
): Promise<string | null> {
  const effectiveSignal = signal ?? ctx?.signal;
  effectiveSignal?.throwIfAborted();
  if (!isSafeCodexSessionId(sessionId)) return null;

  const base = codexHome(ctx);
  const cacheKey = `${base}\0${sessionId}`;
  const cached = rolloutPathCache.get(cacheKey);
  if (cached) {
    if (await isRegularFile(cached)) return cached;
    rolloutPathCache.delete(cacheKey);
  }
  effectiveSignal?.throwIfAborted();
  const found = await scanCodexRolloutFile(base, sessionId, effectiveSignal);
  if (found) rolloutPathCache.set(cacheKey, found);
  return found;
}

async function scanCodexRolloutFile(base: string, sessionId: string, effectiveSignal?: AbortSignal): Promise<string | null> {
  const sessionsRoot = join(base, "sessions");
  const topEntries = await safeReaddir(sessionsRoot);
  effectiveSignal?.throwIfAborted();

  let scannedDirs = 0;
  let budgetHit = false;
  const years = topEntries.filter((name) => YEAR_DIR.test(name)).sort((a, b) => b.localeCompare(a));
  for (const year of years) {
    if (scannedDirs >= MAX_SCANNED_DIRS) {
      budgetHit = true;
      break;
    }
    const yearDir = join(sessionsRoot, year);
    const months = (await safeReaddir(yearDir)).filter((name) => TWO_DIGIT_DIR.test(name)).sort((a, b) => b.localeCompare(a));
    effectiveSignal?.throwIfAborted();
    for (const month of months) {
      if (scannedDirs >= MAX_SCANNED_DIRS) {
        budgetHit = true;
        break;
      }
      const monthDir = join(yearDir, month);
      const days = (await safeReaddir(monthDir)).filter((name) => TWO_DIGIT_DIR.test(name)).sort((a, b) => b.localeCompare(a));
      effectiveSignal?.throwIfAborted();
      for (const day of days) {
        if (++scannedDirs > MAX_SCANNED_DIRS) {
          budgetHit = true;
          break;
        }
        const found = await findMatchingFileInDir(join(monthDir, day), sessionId);
        effectiveSignal?.throwIfAborted();
        if (found) return found;
      }
      if (budgetHit) break;
    }
    if (budgetHit) break;
  }
  if (budgetHit) {
    observability.recordTranscriptEvent("scan_budget_hit");
    log.warn(
      "transcript_scan_budget_hit",
      { adapter: "codex", limit: MAX_SCANNED_DIRS },
      { key: "codex:scan_budget_hit" },
    );
  }

  // Flat fallback directly inside `sessions/`
  const directMatches = topEntries.filter((name) => matchesRolloutName(name, sessionId));
  if (directMatches.length) {
    directMatches.sort((a, b) => b.localeCompare(a));
    for (const name of directMatches) {
      const candidate = join(sessionsRoot, name);
      if (await isRegularFile(candidate)) return candidate;
    }
  }

  // Archived rollouts fallback
  const archived = await findMatchingFileInDir(join(base, "archived_sessions"), sessionId);
  effectiveSignal?.throwIfAborted();
  return archived;
}

/** Resolve an `AgentSessionRef` (`path` or `id`) to an on-disk regular rollout JSONL file, or `null` if not present. */
export async function resolveCodexSessionFile(
  ref: AgentSessionRef,
  ctx?: CodexPathContext,
): Promise<string | null> {
  if (ref.kind === "path") {
    const normalized = normalizeCodexPath(ref.value);
    if (!normalized) return null;
    return confinedRegularSessionPath(normalized, codexSessionRoots(ctx));
  }
  return findCodexRolloutFile(ref.value, ctx, ctx?.signal);
}

/**
 * Extract a validated Codex session ID from a rollout JSONL filename:
 * - `rollout-YYYY-MM-DDTHH-MM-SS-<id>.jsonl` (standard Codex naming, preserving hyphenated UUIDs)
 * - `rollout-*-<uuid>.jsonl` (fallback for non-standard rollout prefixes with a UUID suffix)
 * - `<id>.jsonl` (flat session ID filename)
 */
export function extractCodexSessionIdFromRolloutFilename(filename: string): string | null {
  if (!filename.endsWith(".jsonl")) return null;
  const stem = filename.slice(0, -".jsonl".length);
  if (stem.startsWith("rollout-")) {
    const tsMatch = ROLLOUT_TIMESTAMP_ID_RE.exec(stem);
    if (tsMatch?.[1]) {
      return isSafeCodexSessionId(tsMatch[1]) ? tsMatch[1] : null;
    }
    const uuidMatch = ROLLOUT_UUID_SUFFIX_RE.exec(stem);
    if (uuidMatch?.[1]) {
      return isSafeCodexSessionId(uuidMatch[1]) ? uuidMatch[1] : null;
    }
    return null;
  }
  return isSafeCodexSessionId(stem) ? stem : null;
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
      { adapter: "codex", pid, errno },
      { key: `proc_fd:codex:${pid}:${errno}`, ...LSOF_LOG_RATE_LIMIT },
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

export type CodexLsofRunner = (pid: number) => Promise<{ stdout: string }>;

const defaultCodexLsofRunner: CodexLsofRunner = (pid) =>
  execFileAsync(LSOF_PATH, ["-nP", "-Fn", "-p", String(pid)], {
    encoding: "utf8",
    timeout: LSOF_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  });

export async function listOpenFilesDarwin(
  pid: number,
  runLsof: CodexLsofRunner = defaultCodexLsofRunner,
): Promise<string[] | null> {
  try {
    const { stdout } = await runLsof(pid);
    return parseLsofNameLines(stdout);
  } catch (err) {
    const { reason, errno } = classifyLsofError(err);
    observability.recordSessionRefMiss(reason);
    sessionRefLog.warn(
      "lsof_failed",
      { adapter: "codex", pid, reason, errno },
      { key: `lsof:codex:${pid}:${reason}:${errno}`, ...LSOF_LOG_RATE_LIMIT },
    );
    return null;
  }
}

interface RootPrefix {
  readonly prefix: string;
  readonly baseDir: string;
}

function withTrailingSep(dir: string): string {
  return dir.endsWith(sep) ? dir : dir + sep;
}

async function resolveRealDir(dir: string): Promise<string | null> {
  const direct = await realpath(dir).catch(() => null);
  if (direct) return direct;
  const parent = dirname(dir);
  if (parent === dir) return null;
  const realParent = await realpath(parent).catch(() => null);
  return realParent ? join(realParent, basename(dir)) : null;
}

async function collectRootPrefixes(bases: readonly string[], subdirs: readonly string[]): Promise<RootPrefix[]> {
  const seen = new Set<string>();
  const prefixes: RootPrefix[] = [];
  const add = (dir: string, baseDir: string) => {
    const prefix = withTrailingSep(normalize(dir));
    if (seen.has(prefix)) return;
    seen.add(prefix);
    prefixes.push({ prefix, baseDir });
  };

  for (const base of bases) {
    const realBase = await resolveRealDir(base);
    for (const sub of subdirs) {
      const dir = join(base, sub);
      add(dir, base);
      if (realBase && realBase !== base) {
        add(join(realBase, sub), base);
      }
      const realDir = await realpath(dir).catch(() => null);
      if (realDir) {
        add(realDir, base);
      }
    }
  }
  return prefixes;
}

function codexHomeBases(ctx?: CodexPathContext): string[] {
  const base = resolve(codexHome(ctx));
  const home = ctx?.home ?? homedir();
  const defaultBase = resolve(join(home, ".codex"));
  return base === defaultBase ? [base] : [base, defaultBase];
}

interface CodexPidCandidate {
  readonly baseDir: string;
  readonly rolloutPaths: string[];
  lockPath: string | null;
}

/** When a Codex session was created: its id is a UUIDv7, whose first 48 bits are Unix milliseconds. `null` for any other ref. */
export function codexSessionCreatedAtMs(ref: { readonly kind: string; readonly value: string }): number | null {
  const id = ref.kind === "id" ? ref.value : extractCodexSessionIdFromRolloutFilename(ref.value.split(/[\\/]/).at(-1) ?? "");
  const match = id?.match(/^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  return match ? Number.parseInt(`${match[1]}${match[2]}`, 16) : null;
}

type CodexPidContext = CodexPathContext & {
  procRoot?: string;
  platform?: NodeJS.Platform;
  listOpenFiles?: (pid: number) => Promise<string[] | null>;
};

/**
 * Every Codex session a live process has open, by session id: a rollout file or a thread writer lock. A shared Codex
 * daemon can have several. Throws {@link SessionRefUnreadableError} when its open files can't be read.
 */
async function openCodexSessions(pid: number, ctx: CodexPidContext): Promise<Map<string, CodexPidCandidate>> {
  const bases = codexHomeBases(ctx);
  const [rolloutPrefixes, lockPrefixes] = await Promise.all([
    collectRootPrefixes(bases, ["sessions", "archived_sessions"]),
    collectRootPrefixes(bases, ["thread-writer-locks"]),
  ]);

  const platform = ctx.platform ?? process.platform;
  const targets = ctx.listOpenFiles
    ? await ctx.listOpenFiles(pid)
    : ctx.procRoot
      ? await listOpenFilesLinux(pid, ctx.procRoot)
      : platform === "darwin"
        ? await listOpenFilesDarwin(pid)
        : await listOpenFilesLinux(pid, "/proc");
  if (!targets) throw new SessionRefUnreadableError("open files");

  const candidates = new Map<string, CodexPidCandidate>();
  for (const target of targets) {
    if (!target || target.endsWith(" (deleted)")) continue;
    const normTarget = normalize(target);

    const rolloutMatch = rolloutPrefixes.find((entry) => normTarget.startsWith(entry.prefix));
    if (rolloutMatch) {
      const rel = normTarget.slice(rolloutMatch.prefix.length);
      if (!rel) continue;
      const segments = rel.split(/[\\/]/);
      const filename =
        segments.length === 1
          ? segments[0]
          : segments.length === 4 &&
              YEAR_DIR.test(segments[0] ?? "") &&
              TWO_DIGIT_DIR.test(segments[1] ?? "") &&
              TWO_DIGIT_DIR.test(segments[2] ?? "")
            ? segments[3]
            : null;
      if (!filename) continue;
      const id = extractCodexSessionIdFromRolloutFilename(filename);
      if (!id) continue;
      const existing = candidates.get(id);
      if (existing) {
        if (!existing.rolloutPaths.includes(normTarget)) existing.rolloutPaths.push(normTarget);
      } else {
        candidates.set(id, { baseDir: rolloutMatch.baseDir, rolloutPaths: [normTarget], lockPath: null });
      }
      continue;
    }

    const lockMatch = lockPrefixes.find((entry) => normTarget.startsWith(entry.prefix));
    if (lockMatch) {
      const rel = normTarget.slice(lockMatch.prefix.length);
      if (!rel || rel.includes("/") || rel.includes("\\") || !rel.endsWith(".lock")) continue;
      const id = rel.slice(0, -".lock".length);
      if (!isSafeCodexSessionId(id)) continue;
      const existing = candidates.get(id);
      if (existing) {
        if (!existing.lockPath) existing.lockPath = normTarget;
      } else {
        candidates.set(id, { baseDir: lockMatch.baseDir, rolloutPaths: [], lockPath: normTarget });
      }
    }
  }

  return candidates;
}

/** Ids of every session `pid` has open; see {@link openCodexSessions}. */
export async function readCodexPidSessionIds(pid: number, ctx: CodexPidContext = {}): Promise<string[]> {
  return [...(await openCodexSessions(pid, ctx)).keys()];
}

/** Startup locks open within about a second of each other; two chat-box `/clear`s are at least the switch wait apart. */
const SAME_START_MS = 2_000;

/**
 * The current thread among bare locks (no rollout yet). Codex keeps the lock of a `/clear`ed thread that never had a
 * turn, so the newest thread is the current one. A startup can open a companion lock right after the CLI's own, so
 * among threads created together the first wins. `null` when an id carries no creation time.
 */
function currentBareThread(ids: readonly string[]): string | null {
  const threads: { id: string; at: number }[] = [];
  for (const id of ids) {
    const at = codexSessionCreatedAtMs({ kind: "id", value: id });
    if (at === null) return null;
    threads.push({ id, at });
  }
  const newest = Math.max(...threads.map((thread) => thread.at));
  threads.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return threads.find((thread) => newest - thread.at <= SAME_START_MS)?.id ?? null;
}

/**
 * Resolve an active Codex CLI session ID directly from a live process's open file descriptors:
 * - Rollout JSONL files under `<codexHome>/{sessions,archived_sessions}/...`
 * - Thread writer lock files under `<codexHome>/thread-writer-locks/<id>.lock`
 *
 * Inspects both `$CODEX_HOME` (when set) and default `~/.codex` to stay resilient to daemon/pane env
 * mismatches. Uses `/proc/<pid>/fd/*` on Linux (or explicit `procRoot`) and `/usr/sbin/lsof -nP -Fn -p <pid>`
 * on macOS (`darwin`). Throws {@link SessionRefUnreadableError} when open-file inspection is unsupported or unreadable.
 */
export async function readCodexPidSessionId(
  pid: number,
  ctx: CodexPidContext = {},
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const candidates = await openCodexSessions(pid, ctx);
  if (candidates.size === 0) return null;
  if (candidates.size === 1) return candidates.keys().next().value ?? null;

  let bestId: string | null = null;
  let bestHasRollout = false;
  let bestMtime = -1;
  for (const [id, candidate] of candidates) {
    let hasRollout = candidate.rolloutPaths.length > 0;
    let mtime = 0;

    if (hasRollout) {
      for (const rolloutPath of candidate.rolloutPaths) {
        const statMtime = await lstat(rolloutPath).then((s) => s.mtimeMs).catch(() => 0);
        if (statMtime > mtime) mtime = statMtime;
      }
    } else {
      const rolloutPath = await scanCodexRolloutFile(candidate.baseDir, id, ctx.signal).catch(() => null);
      if (rolloutPath) {
        hasRollout = true;
        mtime = await lstat(rolloutPath).then((s) => s.mtimeMs).catch(() => 0);
      }
    }

    if (mtime <= 0 && candidate.lockPath) {
      mtime = await lstat(candidate.lockPath).then((s) => s.mtimeMs).catch(() => 0);
    }

    if (
      bestId === null ||
      (hasRollout && !bestHasRollout) ||
      (hasRollout === bestHasRollout && mtime > bestMtime)
    ) {
      bestId = id;
      bestHasRollout = hasRollout;
      bestMtime = mtime;
    }
  }
  return bestHasRollout ? bestId : (currentBareThread([...candidates.keys()]) ?? bestId);
}
