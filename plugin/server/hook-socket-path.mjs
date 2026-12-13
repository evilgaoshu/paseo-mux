// Deterministic local Unix domain socket path resolution and fail-closed socket directory cleanup
// shared by `server/hook-decision-server.ts` and `server/uninstall-cleanup-core.mjs`.
//
// Security invariants:
// - Strictly <= 100 UTF-8 bytes (safely below macOS's 104-byte sockaddr_un.sun_path limit).
// - Short fallback always lives directly under `/tmp/pmx-hk-<uid>-<hash8>` (never XDG_RUNTIME_DIR).
// - Deepest-existing-ancestor realpath matches Python `os.path.realpath` even before stateBase exists.
// - Cleanup unlinks ONLY an entry literally named `s` when `lstat().isSocket()` and owned by the same UID.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const STATE_DIR_NAME = "paseo-mux";
export const HOOK_DECISION_SOCKET_SUBDIR = "hook";
export const HOOK_DECISION_SOCKET_NAME = "s";
export const HOOK_SOCKET_FALLBACK_ROOT = "/tmp";
export const HOOK_SOCKET_FALLBACK_PREFIX = "pmx-hk-";
/** Hard UTF-8 byte ceiling for Unix socket paths (macOS `sockaddr_un.sun_path` is 104 bytes including NUL). */
export const MAX_UNIX_SOCKET_PATH_BYTES = 100;

/**
 * @typedef {{
 *   env?: Readonly<Record<string, string | undefined>>;
 *   home?: string;
 *   uid?: number;
 *   getuid?: () => number;
 *   ensureStateBase?: boolean;
 * }} ResolveHookSocketPathOptions
 *
 * @typedef {{
 *   readonly ok: true;
 *   readonly socketPath: string;
 *   readonly socketDir: string;
 *   readonly source: "override" | "primary" | "fallback";
 *   readonly stateBase: string;
 *   readonly pathBytes: number;
 * } | {
 *   readonly ok: false;
 *   readonly reason: "path_too_long" | "unsafe_state_base" | "state_base_error";
 *   readonly message: string;
 *   readonly candidatePath?: string;
 *   readonly pathBytes?: number;
 * }} HookSocketPathResolution
 *
 * @typedef {{
 *   dryRun?: boolean;
 *   log?: ((message: string) => void) | null;
 *   getuid?: () => number;
 *   checkSafeDir: (dirPath: string) => { safe: boolean; reason?: string };
 *   result: {
 *     removedFiles: string[];
 *     removedStateDirs: string[];
 *     skippedPaths: Array<{ path: string; reason: string }>;
 *   };
 * }} CleanupHookSocketDirOptions
 */

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * @param {string} value
 * @param {string} home
 * @returns {string}
 */
function expandTilde(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/**
 * @param {number | undefined} uid
 * @param {(() => number) | undefined} getuid
 * @returns {number}
 */
function resolveUid(uid, getuid) {
  const value = uid ?? (typeof getuid === "function" ? getuid() : typeof process.getuid === "function" ? process.getuid() : 0);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Invalid UID for hook socket path: ${String(value)}`);
  }
  return value;
}

/**
 * Resolve `<XDG_STATE_HOME:-~/.local/state>/paseo-mux`.
 * @param {{ env?: Readonly<Record<string, string | undefined>>; home?: string }} [options]
 * @returns {string}
 */
export function resolveHookStateBase(options = {}) {
  const env = options.env ?? process.env;
  const home = path.resolve(options.home ?? os.homedir());
  const configured = typeof env.XDG_STATE_HOME === "string" ? env.XDG_STATE_HOME.trim() : "";
  const xdgState = configured ? path.resolve(home, expandTilde(configured, home)) : path.join(home, ".local", "state");
  return path.join(xdgState, STATE_DIR_NAME);
}

/**
 * Resolve the deepest existing ancestor of `targetPath` via `fs.realpathSync` and append any
 * non-existent trailing path segments. Matches Python `os.path.realpath` on macOS (`/tmp` -> `/private/tmp`)
 * even before `stateBase` exists on disk.
 * @param {string} targetPath
 * @returns {string}
 */
export function canonicalizeDeepestExistingPath(targetPath) {
  const normalized = path.resolve(targetPath);
  /** @type {string[]} */
  const trailing = [];
  let current = normalized;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return trailing.length === 0 ? real : path.join(real, ...trailing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return normalized;
      }
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Compute the 8-hex-char SHA-256 prefix of the canonicalized `stateBase`.
 * @param {string} stateBase
 * @returns {string}
 */
export function computeHookSocketHash8(stateBase) {
  const canonical = canonicalizeDeepestExistingPath(stateBase);
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 8);
}

/**
 * Compute the deterministic short fallback directory `/tmp/pmx-hk-<uid>-<hash8>`.
 * Strictly rooted under `/tmp` (never `XDG_RUNTIME_DIR`).
 * @param {string} stateBase
 * @param {number} [uid]
 * @returns {string}
 */
export function computeHookSocketFallbackDir(stateBase, uid) {
  const effectiveUid = resolveUid(uid, undefined);
  const hash8 = computeHookSocketHash8(stateBase);
  return path.posix.join(HOOK_SOCKET_FALLBACK_ROOT, `${HOOK_SOCKET_FALLBACK_PREFIX}${effectiveUid}-${hash8}`);
}

/**
 * Ensure `stateBase` exists as a real (non-symlink) directory when `ensureStateBase` is requested.
 * @param {string} stateBase
 * @returns {{ ok: true } | { ok: false; reason: "unsafe_state_base" | "state_base_error"; message: string }}
 */
function ensureRealStateBase(stateBase) {
  try {
    const stat = fs.lstatSync(stateBase);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, reason: "unsafe_state_base", message: `State base is not a regular directory: ${stateBase}` };
    }
    return { ok: true };
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return { ok: false, reason: "state_base_error", message: `Cannot inspect state base: ${stateBase}` };
    }
  }
  try {
    fs.mkdirSync(stateBase, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(stateBase);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, reason: "unsafe_state_base", message: `State base is not a regular directory: ${stateBase}` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "state_base_error", message: `Failed to create state base: ${stateBase}` };
  }
}

/**
 * Resolve the deterministic Unix domain socket path for synchronous hook approval decisions:
 * 1. Explicit `PASEO_MUX_HOOK_SOCKET` override (must be `<= 100` UTF-8 bytes; fails closed if longer).
 * 2. Primary `<stateBase>/hook/s` if `<= 100` UTF-8 bytes.
 * 3. Deterministic fallback `/tmp/pmx-hk-<uid>-<hash8>/s` if `<= 100` UTF-8 bytes.
 * 4. Fail closed (`path_too_long`) otherwise.
 * @param {ResolveHookSocketPathOptions} [options]
 * @returns {HookSocketPathResolution}
 */
export function resolveHookSocketPath(options = {}) {
  const env = options.env ?? process.env;
  const home = path.resolve(options.home ?? os.homedir());
  const stateBase = resolveHookStateBase({ env, home });

  const overrideRaw = typeof env.PASEO_MUX_HOOK_SOCKET === "string" ? env.PASEO_MUX_HOOK_SOCKET.trim() : "";
  if (overrideRaw.length > 0) {
    const socketPath = path.resolve(home, expandTilde(overrideRaw, home));
    const pathBytes = Buffer.byteLength(socketPath, "utf8");
    if (pathBytes > MAX_UNIX_SOCKET_PATH_BYTES) {
      return {
        ok: false,
        reason: "path_too_long",
        message: `PASEO_MUX_HOOK_SOCKET exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} UTF-8 bytes (${pathBytes} bytes): ${socketPath}`,
        candidatePath: socketPath,
        pathBytes,
      };
    }
    return {
      ok: true,
      socketPath,
      socketDir: path.dirname(socketPath),
      source: "override",
      stateBase,
      pathBytes,
    };
  }

  if (options.ensureStateBase) {
    const ensured = ensureRealStateBase(stateBase);
    if (!ensured.ok) {
      return {
        ok: false,
        reason: ensured.reason,
        message: ensured.message,
        candidatePath: stateBase,
      };
    }
  }

  const primaryDir = path.join(stateBase, HOOK_DECISION_SOCKET_SUBDIR);
  const primaryPath = path.join(primaryDir, HOOK_DECISION_SOCKET_NAME);
  const primaryBytes = Buffer.byteLength(primaryPath, "utf8");
  if (primaryBytes <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return {
      ok: true,
      socketPath: primaryPath,
      socketDir: primaryDir,
      source: "primary",
      stateBase,
      pathBytes: primaryBytes,
    };
  }

  const effectiveUid = resolveUid(options.uid, options.getuid);
  const fallbackDir = computeHookSocketFallbackDir(stateBase, effectiveUid);
  const fallbackPath = path.posix.join(fallbackDir, HOOK_DECISION_SOCKET_NAME);
  const fallbackBytes = Buffer.byteLength(fallbackPath, "utf8");
  if (fallbackBytes <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return {
      ok: true,
      socketPath: fallbackPath,
      socketDir: fallbackDir,
      source: "fallback",
      stateBase,
      pathBytes: fallbackBytes,
    };
  }

  return {
    ok: false,
    reason: "path_too_long",
    message: `Resolved fallback hook socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} UTF-8 bytes (${fallbackBytes} bytes): ${fallbackPath}`,
    candidatePath: fallbackPath,
    pathBytes: fallbackBytes,
  };
}

/**
 * Safely clean a dedicated hook socket directory (`<stateBase>/hook` or `/tmp/pmx-hk-<uid>-<hash8>`).
 * Only unlinks an entry literally named `HOOK_DECISION_SOCKET_NAME` (`"s"`) when `lstat().isSocket()`
 * is true and owned by the current UID, never follows symlinks, never deletes regular files, FIFOs,
 * or unknown sockets, then removes the directory only if empty (`rmdirSync`).
 * @param {string} dirPath
 * @param {CleanupHookSocketDirOptions} options
 * @returns {void}
 */
export function cleanupHookSocketDir(dirPath, options) {
  const { dryRun = false, log = null, getuid, checkSafeDir, result } = options;

  let dirStat;
  try {
    dirStat = fs.lstatSync(dirPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    return;
  }

  const safety = checkSafeDir(dirPath);
  if (!safety.safe) {
    result.skippedPaths.push({ path: dirPath, reason: safety.reason ?? "unsafe path" });
    log?.(`skipped unsafe hook socket dir (${safety.reason ?? "unsafe path"}): ${dirPath}`);
    return;
  }

  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    result.skippedPaths.push({ path: dirPath, reason: "not a regular directory" });
    log?.(`skipped non-directory hook socket path: ${dirPath}`);
    return;
  }

  const currentUid = typeof getuid === "function" ? getuid() : typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && dirStat.uid !== currentUid) {
    result.skippedPaths.push({ path: dirPath, reason: "owned by another user" });
    log?.(`skipped foreign-owned hook socket dir: ${dirPath}`);
    return;
  }

  /** @type {string[]} */
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return;
  }

  let preservedEntries = 0;
  for (const name of entries) {
    if (name !== HOOK_DECISION_SOCKET_NAME) {
      preservedEntries += 1;
      continue;
    }
    const fullPath = path.join(dirPath, name);
    let entryStat;
    try {
      entryStat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (entryStat.isSymbolicLink() || !entryStat.isSocket()) {
      preservedEntries += 1;
      result.skippedPaths.push({ path: fullPath, reason: "not a Unix socket" });
      log?.(`skipped non-socket entry in hook socket dir: ${fullPath}`);
      continue;
    }
    if (currentUid !== undefined && entryStat.uid !== currentUid) {
      preservedEntries += 1;
      result.skippedPaths.push({ path: fullPath, reason: "owned by another user" });
      log?.(`skipped foreign-owned hook socket: ${fullPath}`);
      continue;
    }
    if (!dryRun) {
      try {
        fs.unlinkSync(fullPath);
        result.removedFiles.push(fullPath);
      } catch {
        preservedEntries += 1;
        continue;
      }
    }
    log?.(`${dryRun ? "[dry-run] would remove hook socket" : "removed hook socket"}: ${fullPath}`);
  }

  if (preservedEntries > 0) {
    log?.(`kept non-empty hook socket dir (preserved ${preservedEntries} entries): ${dirPath}`);
    return;
  }

  if (dryRun) {
    log?.(`[dry-run] would remove empty hook socket dir: ${dirPath}`);
    return;
  }

  try {
    fs.rmdirSync(dirPath);
    result.removedStateDirs.push(dirPath);
    log?.(`removed hook socket dir: ${dirPath}`);
  } catch {
    // Directory not empty or already removed.
  }
}
