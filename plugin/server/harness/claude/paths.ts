import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, resolve } from "node:path";
import { SessionRefUnreadableError } from "../../backend/agent-probes.js";
import { sleep } from "../../backend/async.js";
import { pidExists } from "../../backend/process-instance.js";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { confinedRegularSessionPath } from "../../activity.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { LruCache } from "../../lru.js";
import { observability } from "../../observability.js";

const sessionRefLog = createLogger("session-ref");
const CLAUDE_PID_LOG_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;
const log = createLogger("transcript");

const MAX_PROJECT_SCAN = 2048;
/** Bound on remembered `(projects dir, session id) -> transcript path` scan hits. */
export const MAX_CACHED_PROJECT_SCAN_PATHS = 256;

/**
 * Last project-scan hit per `(projects dir, session id)`, used only after the primary encoded-cwd lookups miss (a
 * worktree or drifted cwd). Spares the up-to-2048-directory walk; a hit is re-verified with `lstat` exactly as the scan
 * would accept it (a regular file in a real, non-symlinked project directory) and otherwise falls back to the scan.
 */
const projectScanCache = new LruCache<string, string>(MAX_CACHED_PROJECT_SCAN_PATHS);

/** Tests: forget remembered project-scan hits. */
export function clearClaudeProjectScanCache(): void {
  projectScanCache.clear();
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}
const MAX_PID_SESSION_BYTES = 64 * 1024;

export interface ClaudePathContext {
  cwd?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

function expandConfigDir(value: string, cwd: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return resolve(home, value.slice(2));
  return resolve(cwd, value);
}

/** Resolve Claude Code's config directory (`CLAUDE_CONFIG_DIR` or `~/.claude`). */
export function claudeConfigDir(ctx: ClaudePathContext = {}): string {
  const home = ctx.home ?? homedir();
  const env = ctx.env ?? process.env;
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? expandConfigDir(configured, ctx.cwd || home, home) : join(home, ".claude");
}

/** Root directory holding per-project Claude Code JSONL transcripts (`<configDir>/projects`). */
export function claudeProjectsDir(ctx: ClaudePathContext = {}): string {
  return join(claudeConfigDir(ctx), "projects");
}

/** Root directory holding Claude Code plan markdown files (`<configDir>/plans`). */
export function claudePlansDir(ctx: ClaudePathContext = {}): string {
  return join(claudeConfigDir(ctx), "plans");
}

/**
 * Directories under which Claude Code JSONL transcripts may reside.
 * Includes both the configured `CLAUDE_CONFIG_DIR` (when set) and the default `~/.claude/projects`
 * so a daemon/pane env mismatch does not falsely reject default-location sessions.
 */
export function claudeSessionRoots(ctx: ClaudePathContext = {}): string[] {
  const primary = claudeProjectsDir(ctx);
  const home = ctx.home ?? homedir();
  const fallback = join(home, ".claude", "projects");
  return primary === fallback ? [primary] : [primary, fallback];
}

/**
 * Claude Code encodes a project working directory into a single folder name under `projects/`
 * by replacing every non-alphanumeric character with `-` (e.g. `/home/u/my.repo` -> `-home-u-my-repo`).
 */
export function encodeClaudeCwd(cwd: string): string {
  const normalized = cwd ? resolve(cwd) : "";
  return normalized.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * Validate a Claude Code session ID before using it in filenames or CLI flags.
 * Rejects leading dashes (flags), path separators, traversal segments, and control characters.
 */
export function isValidClaudeSessionId(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length >= 4 &&
    value.length <= 256 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) &&
    !value.includes("..")
  );
}

/** Normalize an explicit `.jsonl` transcript path, rejecting relative paths, NUL bytes, and `..` segments. */
export function normalizeClaudeSessionPath(value: string): string | undefined {
  if (!value || value.length > 4096 || !isAbsolute(value) || value.includes("\0")) return undefined;
  if (value.split(/[\\/]/).includes("..") || extname(value) !== ".jsonl") return undefined;
  return normalize(value);
}

/** Deterministic primary transcript path for a Claude Code session ID and working directory. */
export function primaryClaudeSessionPath(
  sessionId: string,
  cwd: string,
  ctx: ClaudePathContext = {},
): string | null {
  if (!isValidClaudeSessionId(sessionId) || !cwd) return null;
  return join(claudeProjectsDir(ctx), encodeClaudeCwd(cwd), `${sessionId}.jsonl`);
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

const PID_SESSION_READ_ATTEMPTS = 3;
const PID_SESSION_RETRY_DELAY_MS = 20;

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Read a live Claude Code process's native PID session record (`${CLAUDE_CONFIG_DIR:-~/.claude}/sessions/<pid>.json`).
 * Rejects symlinks, oversized files, PID mismatches, and invalid session IDs. Claude rewrites the file in place, so a
 * read can catch it half-written: invalid JSON is read again, and then throws {@link SessionRefUnreadableError} like
 * any other failed read. So does a missing file while the process lives: `/restart` deletes it and replaces the program
 * under the same PID, and the new one writes it again a second or two later. `null` when the process is gone too.
 */
export async function readClaudePidSessionId(
  pid: number,
  ctx: ClaudePathContext = {},
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const filePath = join(claudeConfigDir(ctx), "sessions", `${pid}.json`);
  const reject = (
    reason: "unsafe_or_oversized" | "pid_mismatch" | "invalid_session_id" | "read_error",
    errno?: string,
  ): null => {
    observability.recordSessionRefMiss(`claude_pid_${reason}`);
    sessionRefLog.warn(
      "claude_pid_session_rejected",
      {
        reason,
        pid,
        ...(errno ? { errno } : {}),
      },
      {
        key: `claude_pid:${pid}:${reason}:${errno ?? ""}`,
        ...CLAUDE_PID_LOG_RATE_LIMIT,
      },
    );
    return null;
  };

  const unreadable = (errno: string): SessionRefUnreadableError => {
    reject("read_error", errno);
    return new SessionRefUnreadableError("PID session file");
  };

  // Not logged: every Claude process is without the file for a moment after it starts.
  const missing = (): null => {
    if (pidExists(pid)) throw new SessionRefUnreadableError("PID session file");
    return null;
  };

  let stat;
  try {
    stat = await lstat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return missing();
    throw unreadable(extractErrorCode(err));
  }
  if (!stat.isFile() || stat.size > MAX_PID_SESSION_BYTES) {
    return reject("unsafe_or_oversized");
  }

  let record: Record<string, unknown> | null = null;
  for (let attempt = 1; record === null; attempt++) {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return missing();
      throw unreadable(extractErrorCode(err));
    }
    record = parseJsonObject(text);
    if (record === null) {
      if (attempt === PID_SESSION_READ_ATTEMPTS) throw unreadable("invalid_json");
      await sleep(PID_SESSION_RETRY_DELAY_MS);
    }
  }
  if (record.pid !== pid) {
    return reject("pid_mismatch");
  }
  if (typeof record.sessionId !== "string" || !isValidClaudeSessionId(record.sessionId)) {
    return reject("invalid_session_id");
  }
  return record.sessionId;
}

/**
 * Resolve an `AgentSessionRef` (`kind: "path"` or `kind: "id"`) to an existing Claude Code JSONL file on disk.
 * For `kind: "id"`:
 *  1. Checks `<projectsDir>/<encodeClaudeCwd(cwd)>/<id>.jsonl`
 *  2. Checks `<projectsDir>/<encodeClaudeCwd(realpath(cwd))>/<id>.jsonl` when `cwd` is a symlink
 *  3. Falls back to scanning `<projectsDir>/<project>/<id>.jsonl` (handles worktrees / cwd drift)
 */
export async function resolveClaudeSessionFile(
  ref: AgentSessionRef,
  ctx: ClaudePathContext & { cwd: string },
): Promise<string | null> {
  ctx.signal?.throwIfAborted();
  if (ref.kind === "path") {
    const normalized = normalizeClaudeSessionPath(ref.value);
    if (!normalized) return null;
    return confinedRegularSessionPath(normalized, claudeSessionRoots(ctx));
  }
  if (!isValidClaudeSessionId(ref.value)) return null;

  const projectsDir = claudeProjectsDir(ctx);
  const fileName = `${ref.value}.jsonl`;
  const checkedDirs = new Set<string>();

  if (ctx.cwd) {
    const primaryDirName = encodeClaudeCwd(ctx.cwd);
    checkedDirs.add(primaryDirName);
    const primary = join(projectsDir, primaryDirName, fileName);
    if (await isRegularFile(primary)) return primary;

    const realCwd = await realpath(ctx.cwd).catch(() => null);
    ctx.signal?.throwIfAborted();
    if (realCwd) {
      const realDirName = encodeClaudeCwd(realCwd);
      if (!checkedDirs.has(realDirName)) {
        checkedDirs.add(realDirName);
        const realCandidate = join(projectsDir, realDirName, fileName);
        if (await isRegularFile(realCandidate)) return realCandidate;
      }
    }
  }

  const cacheKey = `${projectsDir}\0${ref.value}`;
  const cached = projectScanCache.get(cacheKey);
  if (cached) {
    const projectDir = dirname(cached);
    if (!checkedDirs.has(basename(projectDir)) && await isRealDirectory(projectDir) && await isRegularFile(cached)) {
      return cached;
    }
    projectScanCache.delete(cacheKey);
  }

  let dir;
  try {
    dir = await opendir(projectsDir);
  } catch (err) {
    const errno = extractErrorCode(err);
    if (errno !== "ENOENT") {
      log.warn("transcript_scan_error", { adapter: "claude", errno }, { key: `claude:scan_error:${errno}` });
    }
    return null;
  }

  let scanned = 0;
  try {
    for await (const entry of dir) {
      if (ctx.signal?.aborted) return null;
      if (++scanned > MAX_PROJECT_SCAN) {
        observability.recordTranscriptEvent("scan_budget_hit");
        log.warn(
          "transcript_scan_budget_hit",
          { adapter: "claude", limit: MAX_PROJECT_SCAN },
          { key: "claude:scan_budget_hit" },
        );
        break;
      }
      if (!entry.isDirectory() || checkedDirs.has(entry.name)) continue;
      const candidate = join(projectsDir, entry.name, fileName);
      if (await isRegularFile(candidate)) {
        projectScanCache.set(cacheKey, candidate);
        return candidate;
      }
    }
  } catch (err) {
    if (!ctx.signal?.aborted) {
      const errno = extractErrorCode(err);
      if (errno !== "ENOENT") {
        log.warn("transcript_scan_error", { adapter: "claude", errno }, { key: `claude:scan_error:${errno}` });
      }
    }
    return null;
  }
  return null;
}
