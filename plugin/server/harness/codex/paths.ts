import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { confinedRegularSessionPath } from "../../activity.js";
import { LruCache } from "../../lru.js";
import type { HarnessHostContext } from "../types.js";

const SAFE_CODEX_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
const YEAR_DIR = /^\d{4}$/;
const TWO_DIGIT_DIR = /^\d{2}$/;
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
  } catch {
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
  const years = topEntries.filter((name) => YEAR_DIR.test(name)).sort((a, b) => b.localeCompare(a));
  for (const year of years) {
    if (scannedDirs >= MAX_SCANNED_DIRS) break;
    const yearDir = join(sessionsRoot, year);
    const months = (await safeReaddir(yearDir)).filter((name) => TWO_DIGIT_DIR.test(name)).sort((a, b) => b.localeCompare(a));
    effectiveSignal?.throwIfAborted();
    for (const month of months) {
      if (scannedDirs >= MAX_SCANNED_DIRS) break;
      const monthDir = join(yearDir, month);
      const days = (await safeReaddir(monthDir)).filter((name) => TWO_DIGIT_DIR.test(name)).sort((a, b) => b.localeCompare(a));
      effectiveSignal?.throwIfAborted();
      for (const day of days) {
        if (++scannedDirs > MAX_SCANNED_DIRS) break;
        const found = await findMatchingFileInDir(join(monthDir, day), sessionId);
        effectiveSignal?.throwIfAborted();
        if (found) return found;
      }
    }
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
