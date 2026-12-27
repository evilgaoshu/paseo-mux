// Shared, synchronous, fail-closed uninstall & cleanup primitives used by both:
// 1. Server automatic uninstall cleanup (`server/uninstall-cleanup.ts`)
// 2. CLI installer/uninstaller (`scripts/install-tmux-hooks.mjs`)
//
// Security invariants:
// - Never follow or overwrite symlinks (lstat + isFile / isDirectory everywhere).
// - Never recursively delete directories (`rmSync(..., { recursive: true })` is forbidden).
// - Only remove known paseo-mux file patterns, then `rmdirSync` empty directories.
// - Reject dangerous or shallow state directory paths (`/`, `$HOME`, `/tmp`, `$XDG_STATE_HOME`, etc.).
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupHookSocketDir, computeHookSocketFallbackDir, HOOK_DECISION_SOCKET_NAME, HOOK_DECISION_SOCKET_SUBDIR } from "./hook-socket-path.mjs";
import { unchainStatusLine } from "./statusline-chain.mjs";

export { HOOK_DECISION_SOCKET_NAME, HOOK_DECISION_SOCKET_SUBDIR };

export const STATE_DIR_NAME = "paseo-mux";
export const FINISHED_UNSEEN_STATE_FILE = "finished-unseen.json";
export const HOOK_SCRIPT_NAME = "paseo-mux-tmux-session.sh";
export const CLAUDE_STATUSLINE_SCRIPT_NAME = "paseo-mux-claude-statusline.sh";
export const TMUX_EVENTS_SUBDIR = "tmux-events";
export const HC_EVENTS_SUBDIR = "hc-events";
export const REX_EVENTS_SUBDIR = "rex-events";
export const CLAUDE_HOOK_EVENT_KEYS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "Interrupt",
]);
export const LEGACY_HOOKS_ENTRY = "paseo-mux-tmux";

export const KNOWN_STATE_FILES = Object.freeze(["claude-quota.json", "agy-quota.json", FINISHED_UNSEEN_STATE_FILE]);

// Files directly under `stateBase` written only by hooks managed by `install-tmux-hooks.mjs`
// (`paseo-mux-claude-statusline.sh` writes `claude-quota.json` via `.claude-quota-*.tmp`).
const HOOK_STATE_BASE_PATTERNS = Object.freeze([
  /^claude-quota\.json$/,
  /^\.claude-quota-[A-Za-z0-9._-]+\.tmp$/,
]);

const KNOWN_STATE_BASE_PATTERNS = Object.freeze([
  ...HOOK_STATE_BASE_PATTERNS,
  /^agy-quota\.json$/,
  /^finished-unseen\.json$/,
  /^settled-head-[0-9a-f]{64}\.json(?:\.\d+\.[0-9a-f]+\.tmp)?$/,
  // Orphaned atomic-write temp files from the server's quota cache and finished-unseen state writers.
  /^(?:claude-quota|agy-quota|finished-unseen)\.json\.\d+\.[0-9a-f]+\.tmp$/,
]);

// Session-file temp names: `<file>.<pid>.tmp` (Pi hook script), `<file>.<pid>-<hex>.tmp` (server
// `hookSessionTempPath` in `server/backend/hook-store.ts`), and `<file>.<pid>.<hex>.tmp` (accepted before; kept).
const TMUX_SESSION_PATTERNS = Object.freeze([
  /^pane-\d+\.json$/,
  /^pane-\d+\.json\.\d+(?:[.-][0-9a-f]+)?\.tmp$/,
  /^\.rec-[A-Za-z0-9._-]+\.tmp$/,
]);

const HC_SESSION_PATTERNS = Object.freeze([
  /^addr-[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:__[A-Za-z0-9][A-Za-z0-9._-]{0,63})?\.json$/,
  /^addr-[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:__[A-Za-z0-9][A-Za-z0-9._-]{0,63})?\.json\.\d+(?:[.-][0-9a-f]+)?\.tmp$/,
  /^\.rec-[A-Za-z0-9._-]+\.tmp$/,
]);

const REX_SESSION_PATTERNS = Object.freeze([
  /^block-[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/,
  /^block-[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json\.\d+(?:[.-][0-9a-f]+)?\.tmp$/,
  /^\.rec-[A-Za-z0-9._-]+\.tmp$/,
  // Orphaned atomic-write temp files from the server's Rex hook writer (`server/rex/hooks.ts`).
  /^\.rex-\d+-[0-9a-f]+\.tmp$/,
]);

const LEGACY_HOOK_STATE_PATTERNS = Object.freeze([
  ...TMUX_SESSION_PATTERNS,
  ...HC_SESSION_PATTERNS,
  ...REX_SESSION_PATTERNS,
]);

// Immutable per-event async hook files: `<prefix>-<tsMs>-(ev|perm)-<pid>-<hex8>.json` and `.ev-*.tmp`.
const TMUX_EVENT_PATTERNS = Object.freeze([
  /^pane-\d+-\d+-(?:ev|perm)-\d+-[0-9a-f]{8}\.json$/,
  /^\.ev-[A-Za-z0-9._-]+\.tmp$/,
]);

const HC_EVENT_PATTERNS = Object.freeze([
  /^addr-[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:__[A-Za-z0-9][A-Za-z0-9._-]{0,63})?-\d+-(?:ev|perm)-\d+-[0-9a-f]{8}\.json$/,
  /^\.ev-[A-Za-z0-9._-]+\.tmp$/,
]);

const REX_EVENT_PATTERNS = Object.freeze([
  /^block-[A-Za-z0-9][A-Za-z0-9._-]{0,127}-\d+-(?:ev|perm)-\d+-[0-9a-f]{8}\.json$/,
  /^\.ev-[A-Za-z0-9._-]+\.tmp$/,
]);

const ATTACHMENT_PATTERNS = Object.freeze([
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/i,
]);

const FORBIDDEN_SYSTEM_SUBTREES = Object.freeze([
  "/etc",
  "/usr",
  "/opt",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/dev",
  "/proc",
  "/sys",
  "/run",
  "/System",
  "/Library",
  "/Applications",
]);

const FORBIDDEN_EXACT_SYSTEM_DIRS = Object.freeze([
  "/var",
  "/var/tmp",
  "/tmp",
  "/private",
  "/private/tmp",
  "/private/var",
  "/home",
  "/Users",
  "/root",
]);

/**
 * @typedef {{
 *   env?: Readonly<Record<string, string | undefined>>;
 *   home?: string;
 * }} StateDirSafetyOptions
 *
 * @typedef {{
 *   safe: boolean;
 *   reason?: string;
 *   resolved?: string;
 * }} StateDirSafetyResult
 *
 * @typedef {{
 *   dryRun?: boolean;
 *   removeIfEmpty?: boolean;
 * }} ConfigCleanupOptions
 *
 * @typedef {"absent" | "skipped-symlink" | "unchanged" | "removed"} ConfigCleanupStatus
 *
 * @typedef {"all" | "hooks"} CleanupStateScope
 *
 * @typedef {{
 *   env?: Readonly<Record<string, string | undefined>>;
 *   home?: string;
 *   dryRun?: boolean;
 *   scope?: CleanupStateScope;
 *   getuid?: () => number;
 *   log?: (message: string) => void;
 * }} CleanupStateDirsOptions
 *
 * @typedef {{
 *   removedFiles: string[];
 *   removedStateDirs: string[];
 *   skippedPaths: Array<{ path: string; reason: string }>;
 * }} CleanupStateDirsResult
 *
 * @typedef {{
 *   home: string;
 *   xdgState: string;
 *   protectedAncestors: Set<string>;
 *   tempRoots: Set<string>;
 *   forbiddenExact: Set<string>;
 *   forbiddenSubtrees: Set<string>;
 * }} SafetyContext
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
export function expandTilde(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/**
 * @param {string | undefined} configured
 * @param {string} fallback
 * @param {string} home
 * @returns {string}
 */
export function resolveDir(configured, fallback, home) {
  const trimmed = typeof configured === "string" ? configured.trim() : "";
  return trimmed ? path.resolve(home, expandTilde(trimmed, home)) : fallback;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} target
 * @param {number} fallback
 * @returns {number}
 */
export function existingFileMode(target, fallback) {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isFile()) return stat.mode & 0o777;
  } catch {
    // Ignore missing file.
  }
  return fallback;
}

/**
 * Atomically write a regular file while refusing to clobber symlinks or non-regular files.
 * @param {string} target
 * @param {string} content
 * @param {number} [mode]
 * @returns {void}
 */
export function writeAtomic(target, content, mode = 0o644) {
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${target}`);
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode });
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
}

/**
 * @param {string} dirPath
 * @returns {boolean}
 */
export function tryRmdirIfEmpty(dirPath) {
  try {
    fs.rmdirSync(dirPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} filePath
 * @param {string} marker
 * @param {boolean} [prefixOnly]
 * @returns {boolean}
 */
export function isManagedFile(filePath, marker, prefixOnly = false) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return false;
    const text = fs.readFileSync(filePath, "utf8");
    return prefixOnly ? text.startsWith(marker) : text.includes(marker);
  } catch {
    return false;
  }
}

/**
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {boolean}
 */
function isSameOrAncestor(ancestor, descendant) {
  const rel = path.relative(ancestor, descendant);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {boolean}
 */
function isStrictDescendant(ancestor, descendant) {
  const rel = path.relative(ancestor, descendant);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * @param {Set<string>} set
 * @param {string} candidate
 * @returns {void}
 */
function addResolvedAndReal(set, candidate) {
  if (typeof candidate !== "string" || !candidate.trim()) return;
  const resolved = path.resolve(candidate.trim());
  set.add(resolved);
  try {
    set.add(fs.realpathSync(resolved));
  } catch {
    // Path may not exist; lexical check still applies.
  }
}

/**
 * @param {string} candidate
 * @param {SafetyContext} ctx
 * @returns {{ safe: boolean; reason?: string }}
 */
function checkResolvedPathSafety(candidate, ctx) {
  const parsed = path.parse(candidate);
  if (candidate === parsed.root) {
    return { safe: false, reason: "filesystem root is forbidden" };
  }

  for (const exact of ctx.forbiddenExact) {
    if (candidate === exact) {
      return { safe: false, reason: `protected directory (${exact})` };
    }
  }

  for (const ancestorTarget of ctx.protectedAncestors) {
    if (isSameOrAncestor(candidate, ancestorTarget)) {
      return { safe: false, reason: `protected home/state directory or ancestor (${ancestorTarget})` };
    }
  }

  for (const tmpRoot of ctx.tempRoots) {
    if (isSameOrAncestor(candidate, tmpRoot)) {
      return { safe: false, reason: `protected temp directory (${tmpRoot})` };
    }
  }

  for (const sysRoot of ctx.forbiddenSubtrees) {
    if (isSameOrAncestor(sysRoot, candidate)) {
      return { safe: false, reason: `protected system subtree (${sysRoot})` };
    }
  }

  const rel = candidate.slice(parsed.root.length);
  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length < 2) {
    return { safe: false, reason: "path is too shallow" };
  }
  if (segments.length === 2) {
    let underTemp = false;
    for (const tmpRoot of ctx.tempRoots) {
      if (isStrictDescendant(tmpRoot, candidate)) {
        underTemp = true;
        break;
      }
    }
    if (!underTemp) {
      return { safe: false, reason: "path is too shallow" };
    }
  }

  return { safe: true };
}

/**
 * @param {StateDirSafetyOptions} [options]
 * @returns {SafetyContext}
 */
function buildSafetyContext(options = {}) {
  const env = options.env ?? process.env;
  const home = path.resolve(options.home ?? os.homedir());
  const xdgState = resolveDir(env.XDG_STATE_HOME, path.join(home, ".local", "state"), home);

  /** @type {Set<string>} */
  const protectedAncestors = new Set();
  addResolvedAndReal(protectedAncestors, home);
  try {
    addResolvedAndReal(protectedAncestors, os.homedir());
  } catch {
    // Ignore if os.homedir() fails.
  }
  if (typeof env.HOME === "string" && env.HOME.trim()) {
    addResolvedAndReal(protectedAncestors, env.HOME);
  }
  addResolvedAndReal(protectedAncestors, xdgState);

  /** @type {Set<string>} */
  const tempRoots = new Set();
  addResolvedAndReal(tempRoots, "/tmp");
  addResolvedAndReal(tempRoots, "/private/tmp");
  addResolvedAndReal(tempRoots, "/var/tmp");
  try {
    addResolvedAndReal(tempRoots, os.tmpdir());
  } catch {
    // Ignore.
  }
  if (typeof env.TMPDIR === "string" && env.TMPDIR.trim()) {
    addResolvedAndReal(tempRoots, env.TMPDIR);
  }

  /** @type {Set<string>} */
  const forbiddenExact = new Set();
  for (const dir of FORBIDDEN_EXACT_SYSTEM_DIRS) {
    addResolvedAndReal(forbiddenExact, dir);
  }
  for (const sub of [".local", ".config", ".cache"]) {
    addResolvedAndReal(forbiddenExact, path.join(home, sub));
  }

  /** @type {Set<string>} */
  const forbiddenSubtrees = new Set();
  for (const dir of FORBIDDEN_SYSTEM_SUBTREES) {
    forbiddenSubtrees.add(path.resolve(dir));
  }

  return { home, xdgState, protectedAncestors, tempRoots, forbiddenExact, forbiddenSubtrees };
}

/**
 * Validate whether `dirPath` is safe for cleaning known paseo-mux state files and `rmdir` if empty.
 * Rejects `/`, `$HOME`, `/tmp`, `$XDG_STATE_HOME`, ancestors of `$HOME`, system subtrees,
 * shallow paths, symlinks, and paths whose realpath resolves to an unsafe location.
 * @param {string} dirPath
 * @param {StateDirSafetyOptions} [options]
 * @returns {StateDirSafetyResult}
 */
export function isSafeStateDir(dirPath, options = {}) {
  if (typeof dirPath !== "string" || !dirPath.trim()) {
    return { safe: false, reason: "empty path" };
  }
  const ctx = buildSafetyContext(options);
  const resolved = path.resolve(ctx.home, expandTilde(dirPath.trim(), ctx.home));
  const lexical = checkResolvedPathSafety(resolved, ctx);
  if (!lexical.safe) {
    return { safe: false, reason: lexical.reason, resolved };
  }

  try {
    const stat = fs.lstatSync(resolved);
    if (!stat.isDirectory()) {
      return { safe: false, reason: "not a regular directory (symlink or file)", resolved };
    }
    const real = fs.realpathSync(resolved);
    if (real !== resolved) {
      const realCheck = checkResolvedPathSafety(real, ctx);
      if (!realCheck.safe) {
        return { safe: false, reason: `realpath unsafe: ${realCheck.reason}`, resolved };
      }
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return { safe: false, reason: "inaccessible directory", resolved };
    }
  }

  return { safe: true, resolved };
}

/**
 * @param {unknown} command
 * @param {string} expectedHookCommand
 * @returns {boolean}
 */
export function isManagedHookCommand(command, expectedHookCommand) {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  return (
    trimmed === expectedHookCommand ||
    trimmed.endsWith(`/${HOOK_SCRIPT_NAME}`) ||
    trimmed.endsWith(`\\${HOOK_SCRIPT_NAME}`)
  );
}

/**
 * @param {unknown} statusLine
 * @param {string} expectedStatusLineCommand
 * @returns {boolean}
 */
export function isManagedClaudeStatusLine(statusLine, expectedStatusLineCommand) {
  if (!isPlainObject(statusLine)) return false;
  if (statusLine.type !== undefined && statusLine.type !== "command") return false;
  if (typeof statusLine.command !== "string") return false;
  const trimmed = statusLine.command.trim();
  if (!trimmed) return false;
  return (
    trimmed === expectedStatusLineCommand ||
    trimmed.endsWith(`/${CLAUDE_STATUSLINE_SCRIPT_NAME}`) ||
    trimmed.endsWith(`\\${CLAUDE_STATUSLINE_SCRIPT_NAME}`)
  );
}

/**
 * @param {string} configPath
 * @returns {{ status: "absent" } | { status: "skipped-symlink" } | { status: "invalid" } | { status: "error"; error: unknown } | { status: "ok"; data: Record<string, unknown> }}
 */
function readRegularJsonConfig(configPath) {
  let stat;
  try {
    stat = fs.lstatSync(configPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { status: "absent" };
    return { status: "error", error };
  }
  if (!stat.isFile()) {
    return { status: "skipped-symlink" };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!isPlainObject(parsed)) return { status: "invalid" };
    return { status: "ok", data: parsed };
  } catch (error) {
    return { status: "error", error };
  }
}

/**
 * Remove our managed hook command from one or more event keys in a Claude/Codex hooks JSON file.
 * Preserves all foreign user hooks, unrelated settings, file permissions, and symlinks.
 * @param {string} configPath
 * @param {string} hookCommand
 * @param {string | readonly string[]} eventKeys
 * @param {ConfigCleanupOptions} [options]
 * @returns {ConfigCleanupStatus}
 */
export function removeClaudeLikeHookConfig(configPath, hookCommand, eventKeys, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const removeIfEmpty = Boolean(options.removeIfEmpty);
  const read = readRegularJsonConfig(configPath);
  if (read.status !== "ok") return read.status === "skipped-symlink" ? "skipped-symlink" : "absent";

  const raw = read.data;
  if (!isPlainObject(raw.hooks)) return "unchanged";

  const keys = typeof eventKeys === "string" ? [eventKeys] : eventKeys;
  const nextHooks = { ...raw.hooks };
  let changed = false;

  for (const eventKey of keys) {
    if (!Array.isArray(nextHooks[eventKey])) continue;
    const before = nextHooks[eventKey];
    let keyChanged = false;
    const after = [];
    for (const entry of before) {
      if (isPlainObject(entry) && Array.isArray(entry.hooks)) {
        const filteredHooks = entry.hooks.filter(
          (/** @type {unknown} */ hook) => !(isPlainObject(hook) && isManagedHookCommand(hook.command, hookCommand)),
        );
        if (filteredHooks.length !== entry.hooks.length) {
          keyChanged = true;
          if (filteredHooks.length > 0) after.push({ ...entry, hooks: filteredHooks });
          continue;
        }
      }
      after.push(entry);
    }
    if (keyChanged) {
      changed = true;
      if (after.length > 0) nextHooks[eventKey] = after;
      else delete nextHooks[eventKey];
    }
  }
  if (!changed) return "unchanged";

  const next = { ...raw };
  if (Object.keys(nextHooks).length > 0) next.hooks = nextHooks;
  else delete next.hooks;

  if (!dryRun) {
    if (removeIfEmpty && Object.keys(next).length === 0) {
      fs.rmSync(configPath, { force: true });
    } else {
      writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`, existingFileMode(configPath, 0o644));
    }
  }
  return "removed";
}

/**
 * @param {string} configPath
 * @param {ConfigCleanupOptions} [options]
 * @returns {ConfigCleanupStatus}
 */
export function removeAgyHookConfig(configPath, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const read = readRegularJsonConfig(configPath);
  if (read.status !== "ok") return read.status === "skipped-symlink" ? "skipped-symlink" : "absent";

  const raw = read.data;
  if (!Object.hasOwn(raw, LEGACY_HOOKS_ENTRY)) return "unchanged";
  const next = { ...raw };
  delete next[LEGACY_HOOKS_ENTRY];
  if (!dryRun) {
    if (Object.keys(next).length === 0) {
      fs.rmSync(configPath, { force: true });
    } else {
      writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`, existingFileMode(configPath, 0o644));
    }
  }
  return "removed";
}

/**
 * @param {string} configPath
 * @param {string} statusLineCommand
 * @param {ConfigCleanupOptions} [options]
 * @returns {ConfigCleanupStatus}
 */
export function removeClaudeStatusLineConfig(configPath, statusLineCommand, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const read = readRegularJsonConfig(configPath);
  if (read.status !== "ok") return read.status === "skipped-symlink" ? "skipped-symlink" : "absent";

  const raw = read.data;
  // A chained statusLine gets the user's own command back; a plain managed one is removed.
  const unchained = unchainStatusLine(raw.statusLine, CLAUDE_STATUSLINE_SCRIPT_NAME);
  if (!unchained && !isManagedClaudeStatusLine(raw.statusLine, statusLineCommand)) return "unchanged";

  const next = { ...raw };
  if (unchained) next.statusLine = unchained;
  else delete next.statusLine;
  if (!dryRun) {
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`, existingFileMode(configPath, 0o600));
  }
  return "removed";
}

/**
 * @param {string} name
 * @param {Iterable<RegExp>} patterns
 * @returns {boolean}
 */
function matchesAny(name, patterns) {
  for (const pattern of patterns) {
    if (pattern.test(name)) return true;
  }
  return false;
}

/**
 * @param {string} dirPath
 * @param {Iterable<RegExp>} patterns
 * @param {{
 *   dryRun: boolean;
 *   log: ((message: string) => void) | null;
 *   safetyOptions: StateDirSafetyOptions;
 *   result: CleanupStateDirsResult;
 * }} options
 * @returns {void}
 */
function cleanSingleStateDir(dirPath, patterns, options) {
  const { dryRun, log, safetyOptions, result } = options;
  const safety = isSafeStateDir(dirPath, safetyOptions);
  if (!safety.safe) {
    // Only record/log skips for paths that actually exist or were rejected as unsafe paths.
    result.skippedPaths.push({ path: dirPath, reason: safety.reason ?? "unsafe path" });
    log?.(`skipped unsafe state dir (${safety.reason ?? "unsafe path"}): ${dirPath}`);
    return;
  }

  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    return;
  }
  if (!stat.isDirectory()) {
    result.skippedPaths.push({ path: dirPath, reason: "not a regular directory" });
    log?.(`skipped non-directory state path: ${dirPath}`);
    return;
  }

  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return;
  }

  let preservedEntries = 0;
  for (const name of entries) {
    if (!matchesAny(name, patterns)) {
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
    if (!entryStat.isFile()) {
      preservedEntries += 1;
      log?.(`skipped non-file state entry: ${fullPath}`);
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
    log?.(`${dryRun ? "[dry-run] would remove state file" : "removed state file"}: ${fullPath}`);
  }

  if (preservedEntries > 0) {
    log?.(`kept non-empty state dir (preserved ${preservedEntries} unknown/non-file entries): ${dirPath}`);
    return;
  }

  if (dryRun) {
    log?.(`[dry-run] would remove empty state dir: ${dirPath}`);
    return;
  }

  if (tryRmdirIfEmpty(dirPath)) {
    result.removedStateDirs.push(dirPath);
    log?.(`removed state dir: ${dirPath}`);
  }
}

/**
 * Safely clean known paseo-mux state files and remove empty state directories.
 * Never deletes unknown files, never follows symlinks, never uses recursive `rmSync`,
 * and refuses dangerous or shallow paths.
 * @param {CleanupStateDirsOptions} [options]
 * @returns {CleanupStateDirsResult}
 */
export function cleanupStateDirs(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const scope = options.scope ?? "all";
  if (scope !== "all" && scope !== "hooks") {
    throw new RangeError(`Unknown cleanupStateDirs scope: ${String(scope)}`);
  }
  const log = typeof options.log === "function" ? options.log : null;
  const safetyOptions = { env, home };
  /** @type {CleanupStateDirsResult} */
  const result = {
    removedFiles: [],
    removedStateDirs: [],
    skippedPaths: [],
  };

  const xdgState = resolveDir(env.XDG_STATE_HOME, path.join(home, ".local", "state"), home);
  const stateBase = path.join(xdgState, STATE_DIR_NAME);

  // Build map of candidate dir -> merged set of allowed filename patterns.
  /** @type {Map<string, Set<RegExp>>} */
  const dirPatterns = new Map();
  /**
   * @param {string} dirPath
   * @param {readonly RegExp[]} patterns
   * @returns {void}
   */
  const addCandidate = (dirPath, patterns) => {
    const resolved = path.resolve(dirPath);
    let set = dirPatterns.get(resolved);
    if (!set) {
      set = new Set();
      dirPatterns.set(resolved, set);
    }
    for (const p of patterns) set.add(p);
  };

  // Only inspect default subdirectories inside stateBase when stateBase itself is a real, safe directory.
  let stateBaseIsRealDir = false;
  const stateBaseSafety = isSafeStateDir(stateBase, safetyOptions);
  if (stateBaseSafety.safe) {
    try {
      const stat = fs.lstatSync(stateBase);
      if (stat.isDirectory()) {
        stateBaseIsRealDir = true;
      } else {
        result.skippedPaths.push({ path: stateBase, reason: "not a regular directory" });
        log?.(`skipped non-directory state base: ${stateBase}`);
      }
    } catch {
      // stateBase absent; still check explicit env overrides below.
    }
  } else {
    result.skippedPaths.push({ path: stateBase, reason: stateBaseSafety.reason ?? "unsafe path" });
    log?.(`skipped unsafe state base (${stateBaseSafety.reason ?? "unsafe path"}): ${stateBase}`);
  }

  if (stateBaseIsRealDir) {
    addCandidate(path.join(stateBase, "hc-sessions"), HC_SESSION_PATTERNS);
    addCandidate(path.join(stateBase, "tmux-sessions"), TMUX_SESSION_PATTERNS);
    addCandidate(path.join(stateBase, "rex-sessions"), REX_SESSION_PATTERNS);
    addCandidate(path.join(stateBase, HC_EVENTS_SUBDIR), HC_EVENT_PATTERNS);
    addCandidate(path.join(stateBase, TMUX_EVENTS_SUBDIR), TMUX_EVENT_PATTERNS);
    addCandidate(path.join(stateBase, REX_EVENTS_SUBDIR), REX_EVENT_PATTERNS);
    addCandidate(path.join(stateBase, "hooks"), LEGACY_HOOK_STATE_PATTERNS);
    if (scope === "all") {
      addCandidate(path.join(stateBase, "attachments"), ATTACHMENT_PATTERNS);
    }
  }

  /** @type {Array<[string, readonly RegExp[]]>} */
  const envOverrides = [
    ["PASEO_MUX_HC_STATE_DIR", HC_SESSION_PATTERNS],
    ["PASEO_MUX_TMUX_STATE_DIR", TMUX_SESSION_PATTERNS],
    ["PASEO_MUX_REX_STATE_DIR", REX_SESSION_PATTERNS],
    ["PASEO_MUX_HC_EVENTS_DIR", HC_EVENT_PATTERNS],
    ["PASEO_MUX_TMUX_EVENTS_DIR", TMUX_EVENT_PATTERNS],
    ["PASEO_MUX_REX_EVENTS_DIR", REX_EVENT_PATTERNS],
  ];
  for (const [key, patterns] of envOverrides) {
    const configured = env[key];
    if (typeof configured === "string" && configured.trim()) {
      const resolved = path.resolve(home, expandTilde(configured.trim(), home));
      addCandidate(resolved, patterns);
    }
  }

  for (const [dirPath, patterns] of dirPatterns.entries()) {
    cleanSingleStateDir(dirPath, patterns, { dryRun, log, safetyOptions, result });
  }

  const hookSocketOpts = { dryRun, log, getuid: options.getuid, checkSafeDir: (/** @type {string} */ p) => isSafeStateDir(p, safetyOptions), result };
  if (stateBaseIsRealDir) cleanupHookSocketDir(path.join(stateBase, HOOK_DECISION_SOCKET_SUBDIR), hookSocketOpts);
  if (stateBaseSafety.safe) {
    const uid = typeof options.getuid === "function" ? options.getuid() : undefined;
    cleanupHookSocketDir(computeHookSocketFallbackDir(stateBase, uid), hookSocketOpts);
  }

  if (stateBaseIsRealDir) {
    /** @type {string[]} */
    let entries = [];
    try {
      entries = fs.readdirSync(stateBase);
    } catch {
      entries = [];
    }
    const basePatterns = scope === "hooks" ? HOOK_STATE_BASE_PATTERNS : KNOWN_STATE_BASE_PATTERNS;
    for (const name of entries) {
      if (!matchesAny(name, basePatterns)) continue;
      const filePath = path.join(stateBase, name);
      let stat;
      try {
        stat = fs.lstatSync(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        result.skippedPaths.push({ path: filePath, reason: "not a regular file" });
        log?.(`skipped non-file state path: ${filePath}`);
        continue;
      }
      if (!dryRun) {
        try {
          fs.unlinkSync(filePath);
          result.removedFiles.push(filePath);
        } catch {
          continue;
        }
      }
      log?.(`${dryRun ? "[dry-run] would remove state file" : "removed state file"}: ${filePath}`);
    }
    if (!dryRun) {
      tryRmdirIfEmpty(stateBase);
    }
  }

  return result;
}
