import fs from "node:fs";
import path from "node:path";
import { buildChainedStatusLineCommand, parseChainedStatusLineCommand } from "./statusline-chain.mjs";
import {
  CLAUDE_STATUSLINE_SCRIPT_NAME,
  existingFileMode as existingMode,
  isManagedClaudeStatusLine,
  isManagedHookCommand,
  isPlainObject,
  writeAtomic,
} from "./uninstall-cleanup-core.mjs";

/** Per-hook timeout (seconds) registered on Antigravity CLI (`agy`) synchronous session hooks. */
export const AGY_HOOK_TIMEOUT_SEC = 5;

/**
 * @typedef {{ eventKey: string; matcher?: string; async?: boolean; timeout?: number }} ClaudeLikeHookSpec
 */

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
export function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * @param {string} filePath
 * @returns {"absent" | "file" | "non-regular"}
 */
export function pathKind(filePath) {
  try {
    return fs.lstatSync(filePath).isFile() ? "file" : "non-regular";
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "absent";
    throw error;
  }
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
export function isNonRegularPath(filePath) {
  return pathKind(filePath) === "non-regular";
}

/**
 * @param {string} filePath
 * @returns {string | null}
 */
export function readRegularText(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Abbreviate a leading `home` prefix as `~` for user-facing display.
 * @param {string} filePath
 * @param {string} home
 * @returns {string}
 */
export function abbreviateHomePath(filePath, home) {
  const normHome = home.endsWith(path.sep) && home.length > 1 ? home.slice(0, -1) : home;
  if (!normHome) return filePath;
  if (filePath === normHome) return "~";
  if (filePath.startsWith(`${normHome}${path.sep}`)) {
    return `~${filePath.slice(normHome.length)}`;
  }
  return filePath;
}

/**
 * @param {string} filePath
 * @returns {Record<string, unknown>}
 */
export function readJsonSafe(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return {};
    throw error;
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing to read/modify non-regular config file: ${filePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * How the configured statusLine relates to the managed script at `scriptPath`:
 * - `absent`: none configured; the managed script can be set.
 * - `managed`: the plain managed script.
 * - `chained`: the managed script running the user's own command after it (`--chain`).
 * - `chainable`: the user's own `command` statusLine, which can be chained.
 * - `foreign`: anything else; left alone.
 * @param {unknown} statusLine
 * @param {string} scriptPath
 * @returns {"absent" | "managed" | "chained" | "chainable" | "foreign"}
 */
export function classifyClaudeStatusLine(statusLine, scriptPath) {
  if (statusLine === undefined || statusLine === null) return "absent";
  if (isManagedClaudeStatusLine(statusLine, scriptPath)) return "managed";
  if (!isPlainObject(statusLine)) return "foreign";
  if (statusLine.type !== undefined && statusLine.type !== "command") return "foreign";
  if (typeof statusLine.command !== "string" || !statusLine.command.trim()) return "foreign";
  if (parseChainedStatusLineCommand(statusLine.command, CLAUDE_STATUSLINE_SCRIPT_NAME)) return "chained";
  return "chainable";
}

/**
 * @param {string} configPath
 * @param {string} scriptPath
 * @returns {boolean}
 */
export function hasForeignClaudeStatusLine(configPath, scriptPath) {
  if (isNonRegularPath(configPath)) return true;
  if (!fs.existsSync(configPath)) return false;
  const cfg = readJsonSafe(configPath);
  return classifyClaudeStatusLine(cfg.statusLine, scriptPath) === "foreign";
}

/**
 * Point Claude's statusLine at the managed script. A user's own command statusLine is chained rather than
 * replaced: the script records quota from stdin, then runs that command with the same stdin and passes its
 * output and exit code through. Removal restores the original command.
 * @param {string} configPath
 * @param {string} scriptPath
 * @param {boolean} dryRun
 * @returns {"skipped-symlink" | "preserved-custom" | "unchanged" | "updated" | "chained"}
 */
export function upsertClaudeStatusLineConfig(configPath, scriptPath, dryRun) {
  if (isNonRegularPath(configPath)) return "skipped-symlink";
  const cfg = readJsonSafe(configPath);
  const kind = classifyClaudeStatusLine(cfg.statusLine, scriptPath);
  if (kind === "foreign") return "preserved-custom";
  /** @type {Record<string, unknown>} */
  let statusLine = { type: "command", command: scriptPath };
  if (kind === "chained" || kind === "chainable") {
    const current = /** @type {Record<string, unknown>} */ (cfg.statusLine);
    const original =
      kind === "chained"
        ? parseChainedStatusLineCommand(current.command, CLAUDE_STATUSLINE_SCRIPT_NAME)?.originalCommand
        : current.command;
    if (typeof original !== "string") return "preserved-custom";
    statusLine = { ...current, command: buildChainedStatusLineCommand(scriptPath, original) };
  }
  if (isPlainObject(cfg.statusLine) && cfg.statusLine.command === statusLine.command) return "unchanged";
  const next = { ...cfg, statusLine };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o600));
  return kind === "chainable" ? "chained" : "updated";
}

/**
 * Upsert one or more hook event registrations for `hookCommand` into a Claude/Codex JSON config in a single atomic
 * write. Preserves all foreign user hooks on the same events and updates an existing managed entry in-place if its
 * `async` flag or `timeout` differs from the desired spec.
 * @param {string} configPath
 * @param {string} hookCommand
 * @param {readonly ClaudeLikeHookSpec[]} eventSpecs
 * @param {boolean} dryRun
 * @returns {"skipped-symlink" | "unchanged" | "updated"}
 */
export function upsertClaudeLikeHookConfig(configPath, hookCommand, eventSpecs, dryRun) {
  if (isNonRegularPath(configPath)) return "skipped-symlink";
  const cfg = readJsonSafe(configPath);
  /** @type {Record<string, unknown>} */
  const hooks =
    cfg.hooks && typeof cfg.hooks === "object" && !Array.isArray(cfg.hooks)
      ? { .../** @type {Record<string, unknown>} */ (cfg.hooks) }
      : {};

  let changed = false;
  for (const spec of eventSpecs) {
    const wantAsync = Boolean(spec.async);
    const wantTimeout =
      typeof spec.timeout === "number" && Number.isFinite(spec.timeout) && spec.timeout > 0 ? spec.timeout : undefined;
    /** @type {unknown[]} */
    const rawList = Array.isArray(hooks[spec.eventKey]) ? /** @type {unknown[]} */ (hooks[spec.eventKey]) : [];
    let found = false;
    const nextList = rawList.map((entry) => {
      if (!entry || typeof entry !== "object" || !Array.isArray(/** @type {{ hooks?: unknown }} */ (entry).hooks)) {
        return entry;
      }
      const entryObj = /** @type {Record<string, unknown> & { hooks: unknown[] }} */ (entry);
      let entryChanged = false;
      const nextEntryHooks = entryObj.hooks.map((/** @type {unknown} */ h) => {
        if (!h || typeof h !== "object" || /** @type {{ command?: unknown }} */ (h).command !== hookCommand) return h;
        found = true;
        const hObj = /** @type {Record<string, unknown>} */ (h);
        const asyncMatches = wantAsync ? hObj.async === true : !Object.hasOwn(hObj, "async");
        const timeoutMatches = wantTimeout !== undefined ? hObj.timeout === wantTimeout : !Object.hasOwn(hObj, "timeout");
        if (asyncMatches && timeoutMatches) return h;
        entryChanged = true;
        const copy = { ...hObj };
        if (wantAsync) copy.async = true;
        else delete copy.async;
        if (wantTimeout !== undefined) copy.timeout = wantTimeout;
        else delete copy.timeout;
        return copy;
      });
      if (!entryChanged) return entry;
      changed = true;
      return { ...entryObj, hooks: nextEntryHooks };
    });

    if (!found) {
      changed = true;
      const hookEntry = {
        type: "command",
        command: hookCommand,
        ...(wantAsync ? { async: true } : {}),
        ...(wantTimeout !== undefined ? { timeout: wantTimeout } : {}),
      };
      nextList.push({
        ...(spec.matcher ? { matcher: spec.matcher } : {}),
        hooks: [hookEntry],
      });
    }
    hooks[spec.eventKey] = nextList;
  }

  if (!changed) return "unchanged";
  const next = { ...cfg, hooks };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
  return "updated";
}

/**
 * Build the Antigravity CLI (`agy`) `hooks.json` entry under `LEGACY_HOOKS_ENTRY` (`"paseo-mux-tmux"`).
 * `SessionStart` and `PreInvocation` take flat handler arrays (never matcher groups).
 * @param {string} hookCommand
 */
function buildAgyHookEntry(hookCommand) {
  const handler = { type: "command", command: hookCommand, timeout: AGY_HOOK_TIMEOUT_SEC };
  return {
    SessionStart: [{ ...handler }],
    PreInvocation: [{ ...handler }],
  };
}

/**
 * @param {unknown} actual
 * @param {string} hookCommand
 * @returns {boolean}
 */
function isDesiredAgyHookEntry(actual, hookCommand) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const obj = /** @type {Record<string, unknown>} */ (actual);
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !Object.hasOwn(obj, "SessionStart") || !Object.hasOwn(obj, "PreInvocation")) return false;
  for (const key of ["SessionStart", "PreInvocation"]) {
    const list = obj[key];
    if (!Array.isArray(list) || list.length !== 1) return false;
    const item = list[0];
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const h = /** @type {Record<string, unknown>} */ (item);
    const hKeys = Object.keys(h);
    if (
      hKeys.length !== 3 ||
      h.type !== "command" ||
      h.command !== hookCommand ||
      h.timeout !== AGY_HOOK_TIMEOUT_SEC
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} configPath
 * @param {string} hookCommand
 * @param {boolean} dryRun
 * @returns {"skipped-symlink" | "unchanged" | "updated"}
 */
export function upsertAgyHookConfig(configPath, hookCommand, dryRun) {
  if (isNonRegularPath(configPath)) return "skipped-symlink";
  const cfg = readJsonSafe(configPath);
  const existing = cfg["paseo-mux-tmux"];
  if (isDesiredAgyHookEntry(existing, hookCommand)) {
    return "unchanged";
  }
  const desired = buildAgyHookEntry(hookCommand);
  const next = { ...cfg, "paseo-mux-tmux": desired };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
  return "updated";
}

/**
 * Determine whether removing our managed entries from a `hooks.json` file (`codex-hooks` or `agy-hooks`)
 * will delete the file completely (`"remove"`) or rewrite it in place (`"modify"`).
 * Pure read-only helper for accurate `removeFiles` planning.
 * @param {string} configPath
 * @param {"codex-hooks" | "agy-hooks"} kind
 * @param {string} hookCommand
 * @param {readonly string[]} eventKeys
 * @returns {"remove" | "modify"}
 */
export function plannedConfigRemoveAction(configPath, kind, hookCommand, eventKeys) {
  try {
    const cfg = readJsonSafe(configPath);
    if (kind === "agy-hooks") {
      const remainingKeys = Object.keys(cfg).filter((k) => k !== "paseo-mux-tmux");
      return remainingKeys.length === 0 ? "remove" : "modify";
    }
    if (!isPlainObject(cfg.hooks)) return "modify";
    const nextHooks = { ...cfg.hooks };
    for (const eventKey of eventKeys) {
      if (!Array.isArray(nextHooks[eventKey])) continue;
      const after = [];
      for (const entry of nextHooks[eventKey]) {
        if (isPlainObject(entry) && Array.isArray(entry.hooks)) {
          const filtered = entry.hooks.filter(
            (/** @type {unknown} */ h) => !(isPlainObject(h) && isManagedHookCommand(h.command, hookCommand)),
          );
          if (filtered.length !== entry.hooks.length) {
            if (filtered.length > 0) after.push({ ...entry, hooks: filtered });
            continue;
          }
        }
        after.push(entry);
      }
      if (after.length > 0) nextHooks[eventKey] = after;
      else delete nextHooks[eventKey];
    }
    const nextKeys = Object.keys(cfg).filter((k) => k !== "hooks");
    if (Object.keys(nextHooks).length === 0 && nextKeys.length === 0) return "remove";
    return "modify";
  } catch {
    return "modify";
  }
}
