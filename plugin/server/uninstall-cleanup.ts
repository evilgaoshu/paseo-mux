import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PLUGIN_ID = "paseo-mux";
const TMUX_HOOK_MARKER = "paseo4herdr tmux session hook";
const CLAUDE_STATUSLINE_MARKER = "paseo4herdr claude statusline hook";
const PI_COMPANION_MARKER = "// paseo4herdr Pi input companion.";
const HOOK_SCRIPT_NAME = "paseo4herdr-tmux-session.sh";
const CLAUDE_STATUSLINE_SCRIPT_NAME = "paseo4herdr-claude-statusline.sh";
const PI_HOOK_EXT_NAME = "paseo4herdr-tmux-session.ts";
const PI_COMPANION_NAME = "paseo4herdr-pi-input.ts";

export interface UninstallCheckOptions {
  /** Override `$PASEO_HOME` (default `env.PASEO_HOME || path.join(home, ".paseo")`). */
  paseoHome?: string;
  /** Plugin ID to check inside `config.plugins` (default `"paseo-mux"`). */
  pluginId?: string;
  /** Optional plugin directory path; if any remaining entry in `config.plugins` references this path, treat as still installed. */
  pluginDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}

export interface CleanupResult {
  cleaned: boolean;
  removedFiles: string[];
  updatedConfigs: string[];
  removedStateDirs: string[];
}

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

function resolveDir(configured: string | undefined, fallback: string, home: string): string {
  const trimmed = typeof configured === "string" ? configured.trim() : "";
  return trimmed ? path.resolve(home, expandTilde(trimmed, home)) : fallback;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly fail-closed check for whether Paseo has removed this plugin from `$PASEO_HOME/config.json`.
 *
 * Paseo flushes `config.json` (deleting `config.plugins[id]`) strictly BEFORE calling `contribute()`'s cleanup
 * callback on `paseo plugin remove`, while keeping `config.plugins[id]` intact on `disable`, `reload`, and daemon
 * shutdown. Any missing/unreadable/malformed config returns `false` so hooks are never wiped unexpectedly.
 */
export function isPluginRemovedFromPaseoConfig(options: UninstallCheckOptions = {}): boolean {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const pluginId = options.pluginId ?? DEFAULT_PLUGIN_ID;
  const paseoHome = options.paseoHome ?? resolveDir(env.PASEO_HOME, path.join(home, ".paseo"), home);
  const configPath = path.join(paseoHome, "config.json");

  let parsed: unknown;
  try {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile()) return false;
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }

  if (!isPlainObject(parsed)) return false;
  const plugins = parsed.plugins;
  if (!isPlainObject(plugins)) return false;
  if (Object.hasOwn(plugins, pluginId)) return false;

  if (options.pluginDir) {
    const wanted = path.resolve(options.pluginDir);
    for (const entry of Object.values(plugins)) {
      if (isPlainObject(entry) && typeof entry.path === "string" && path.resolve(entry.path) === wanted) {
        return false;
      }
    }
  }

  return true;
}

function existingFileMode(target: string, fallback: number): number {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isFile()) return stat.mode & 0o777;
  } catch {
    // Ignore missing file.
  }
  return fallback;
}

function writeAtomic(target: string, content: string, mode: number): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode });
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function tryRmdirIfEmpty(dirPath: string): void {
  try { fs.rmdirSync(dirPath); } catch { /* ignore ENOENT / ENOTEMPTY / EACCES */ }
}

function isManagedFile(filePath: string, marker: string, prefixOnly = false): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return false;
    const text = fs.readFileSync(filePath, "utf8");
    return prefixOnly ? text.startsWith(marker) : text.includes(marker);
  } catch {
    return false;
  }
}

function removeClaudeLikeHookConfig(
  configPath: string,
  hookCommand: string,
  eventKey: string,
  removeIfEmpty: boolean,
): boolean {
  let raw: unknown;
  try {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile()) return false;
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
  if (!isPlainObject(raw) || !isPlainObject(raw.hooks) || !Array.isArray(raw.hooks[eventKey])) return false;

  const before = raw.hooks[eventKey] as unknown[];
  let changed = false;
  const after: unknown[] = [];
  for (const entry of before) {
    if (isPlainObject(entry) && Array.isArray(entry.hooks)) {
      const filteredHooks = entry.hooks.filter(
        (hook) => !(isPlainObject(hook) && hook.command === hookCommand),
      );
      if (filteredHooks.length !== entry.hooks.length) {
        changed = true;
        if (filteredHooks.length > 0) after.push({ ...entry, hooks: filteredHooks });
        continue;
      }
    }
    after.push(entry);
  }
  if (!changed) return false;

  const nextHooks: Record<string, unknown> = { ...raw.hooks };
  if (after.length > 0) nextHooks[eventKey] = after;
  else delete nextHooks[eventKey];

  const next: Record<string, unknown> = { ...raw };
  if (Object.keys(nextHooks).length > 0) next.hooks = nextHooks;
  else delete next.hooks;

  if (removeIfEmpty && Object.keys(next).length === 0) {
    fs.rmSync(configPath, { force: true });
  } else {
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`, existingFileMode(configPath, 0o644));
  }
  return true;
}

function removeAgyHookConfig(configPath: string): boolean {
  let raw: unknown;
  try {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile()) return false;
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
  if (!isPlainObject(raw) || !Object.hasOwn(raw, "paseo4herdr-tmux")) return false;
  const next: Record<string, unknown> = { ...raw };
  delete next["paseo4herdr-tmux"];
  if (Object.keys(next).length === 0) {
    fs.rmSync(configPath, { force: true });
  } else {
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`, existingFileMode(configPath, 0o644));
  }
  return true;
}

function removeClaudeStatusLineConfig(configPath: string, statusLineCommand: string): boolean {
  let raw: unknown;
  try {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile()) return false;
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
  if (!isPlainObject(raw) || !isPlainObject(raw.statusLine)) return false;
  const cmd = raw.statusLine.command;
  if (typeof cmd !== "string" || (cmd !== statusLineCommand && !cmd.includes(CLAUDE_STATUSLINE_SCRIPT_NAME))) {
    return false;
  }
  const next: Record<string, unknown> = { ...raw };
  delete next.statusLine;
  writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`, existingFileMode(configPath, 0o600));
  return true;
}

/**
 * Fast, synchronous, fail-closed in-process cleanup of paseo-mux managed hooks, Pi companion,
 * and state directories when Paseo removes the plugin (`paseo plugin remove paseo-mux`).
 * Never throws; never touches foreign files or symlinks.
 */
export function cleanupHooksIfPluginRemoved(options: UninstallCheckOptions = {}): CleanupResult {
  const result: CleanupResult = { cleaned: false, removedFiles: [], updatedConfigs: [], removedStateDirs: [] };
  try {
    if (!isPluginRemovedFromPaseoConfig(options)) return result;

    const env = options.env ?? process.env;
    const home = options.home ?? os.homedir();

    const claudeDir = resolveDir(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"), home);
    const codexDir = resolveDir(env.CODEX_HOME, path.join(home, ".codex"), home);
    const agyDir = resolveDir(env.ANTIGRAVITY_CLI_CONFIG_DIR, path.join(home, ".gemini", "config"), home);
    const piDir = resolveDir(env.PI_CODING_AGENT_DIR, path.join(home, ".pi", "agent"), home);

    const claudeHook = path.join(claudeDir, "hooks", HOOK_SCRIPT_NAME);
    const claudeStatusLineScript = path.join(claudeDir, "hooks", CLAUDE_STATUSLINE_SCRIPT_NAME);
    const codexHook = path.join(codexDir, "hooks", HOOK_SCRIPT_NAME);
    const agyHook = path.join(agyDir, "hooks", HOOK_SCRIPT_NAME);
    const piHook = path.join(piDir, "extensions", PI_HOOK_EXT_NAME);
    const piCompanion = path.join(piDir, "extensions", PI_COMPANION_NAME);

    // 1. Remove paseo4herdr entries from hook JSON configs (preserving existing user settings & file modes).
    const configCleanups: Array<() => string | null> = [
      () => {
        const cfg = path.join(claudeDir, "settings.json");
        const hookRemoved = removeClaudeLikeHookConfig(cfg, claudeHook, "SessionStart", false);
        const statusRemoved = removeClaudeStatusLineConfig(cfg, claudeStatusLineScript);
        return hookRemoved || statusRemoved ? cfg : null;
      },
      () => {
        const cfg = path.join(codexDir, "hooks.json");
        return removeClaudeLikeHookConfig(cfg, codexHook, "SessionStart", true) ? cfg : null;
      },
      () => {
        const cfg = path.join(agyDir, "hooks.json");
        return removeAgyHookConfig(cfg) ? cfg : null;
      },
    ];
    for (const run of configCleanups) {
      try {
        const updated = run();
        if (updated) result.updatedConfigs.push(updated);
      } catch {
        // Best effort per target; never block other cleanups.
      }
    }

    // 2. Remove managed hook scripts & extensions (only when regular files carrying our marker).
    const managedFiles: Array<{ filePath: string; marker: string; prefixOnly?: boolean }> = [
      { filePath: claudeHook, marker: TMUX_HOOK_MARKER },
      { filePath: claudeStatusLineScript, marker: CLAUDE_STATUSLINE_MARKER },
      { filePath: codexHook, marker: TMUX_HOOK_MARKER },
      { filePath: agyHook, marker: TMUX_HOOK_MARKER },
      { filePath: piHook, marker: TMUX_HOOK_MARKER },
      { filePath: piCompanion, marker: PI_COMPANION_MARKER, prefixOnly: true },
    ];
    for (const { filePath, marker, prefixOnly } of managedFiles) {
      try {
        if (isManagedFile(filePath, marker, prefixOnly)) {
          fs.rmSync(filePath, { force: true });
          tryRmdirIfEmpty(path.dirname(filePath));
          result.removedFiles.push(filePath);
        }
      } catch {
        // Best effort per file.
      }
    }

    // 3. Remove real (non-symlink) paseo4herdr state files & directories.
    const xdgState = resolveDir(env.XDG_STATE_HOME, path.join(home, ".local", "state"), home);
    const stateBase = path.join(xdgState, "paseo4herdr");
    for (const cacheName of ["claude-quota.json", "agy-quota.json"] as const) {
      const cachePath = path.join(stateBase, cacheName);
      try {
        const stat = fs.lstatSync(cachePath);
        if (stat.isFile()) {
          fs.rmSync(cachePath, { force: true });
          result.removedFiles.push(cachePath);
        }
      } catch {
        // Ignore missing / inaccessible cache files.
      }
    }
    const stateDirs = new Set<string>([
      path.join(stateBase, "hc-sessions"),
      path.join(stateBase, "tmux-sessions"),
      path.join(stateBase, "rex-sessions"),
      path.join(stateBase, "hooks"),
      path.join(stateBase, "attachments"),
    ]);
    for (const key of ["PASEO4HERDR_HC_STATE_DIR", "PASEO4HERDR_TMUX_STATE_DIR", "PASEO4HERDR_REX_STATE_DIR"] as const) {
      const configured = env[key];
      if (typeof configured === "string" && configured.trim()) {
        stateDirs.add(path.resolve(home, expandTilde(configured.trim(), home)));
      }
    }
    for (const dirPath of stateDirs) {
      try {
        const stat = fs.lstatSync(dirPath);
        if (!stat.isDirectory()) continue;
        fs.rmSync(dirPath, { recursive: true, force: true });
        result.removedStateDirs.push(dirPath);
      } catch {
        // Ignore missing / inaccessible dirs.
      }
    }
    tryRmdirIfEmpty(stateBase);

    result.cleaned = true;
    return result;
  } catch {
    return result;
  }
}
