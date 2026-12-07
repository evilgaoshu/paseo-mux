import { HOOK_SCRIPT_NAME, PI_HOOK_EXT_NAME, STATE_DIR_NAME, TMUX_HOOK_MARKER } from "../../shared/persisted-names.js";
import { randomBytes } from "node:crypto";
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentSessionInfo, IntegrationInfo } from "../backend/protocol.js";
import { parseTmuxPaneId, sanitizePaneFilename } from "./ids.js";

export { TMUX_HOOK_MARKER };

export interface TmuxHookStoreOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  stateDir?: string;
}

export interface TmuxHookSessionRecord {
  paneId: string;
  agent: string;
  kind: "id" | "path";
  value: string;
  updatedAt?: string;
  pid?: number;
}

const VALID_AGENTS = new Set(["claude", "codex", "agy", "pi"]);

function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

/** Directory holding per-pane tmux session hook JSON files. */
export function tmuxSessionStateDir(opts: TmuxHookStoreOptions = {}): string {
  if (opts.stateDir) return opts.stateDir;
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const override = env.PASEO4HERDR_TMUX_STATE_DIR?.trim();
  if (override) return resolve(home, expandTilde(override, home));
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdgState ? resolve(home, expandTilde(xdgState, home)) : join(home, ".local", "state");
  return join(stateRoot, STATE_DIR_NAME, "tmux-sessions");
}

/** Path of the JSON file recording the active native session for a tmux pane (`%3` -> `.../pane-3.json`). */
export function tmuxSessionFilePath(rawPaneId: string, opts: TmuxHookStoreOptions = {}): string | null {
  const stem = sanitizePaneFilename(rawPaneId);
  if (!stem) return null;
  return join(tmuxSessionStateDir(opts), `${stem}.json`);
}

/**
 * Read a lightweight tmux session hook mapping for `rawPaneId`.
 * Returns `null` on missing, corrupt, symlinked, or mismatched files (never throws).
 */
export async function readTmuxSessionHook(
  rawPaneId: string,
  opts: TmuxHookStoreOptions = {},
): Promise<AgentSessionInfo | null> {
  const parsedPane = parseTmuxPaneId(rawPaneId);
  if (!parsedPane) return null;
  const filePath = tmuxSessionFilePath(parsedPane, opts);
  if (!filePath) return null;

  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    const raw = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (raw.paneId !== parsedPane) return null;
    const agent = typeof raw.agent === "string" ? raw.agent : "";
    const kind = raw.kind === "path" || raw.kind === "id" ? raw.kind : null;
    const value = typeof raw.value === "string" && raw.value.length > 0 && raw.value.length <= 4096 ? raw.value : null;
    if (!VALID_AGENTS.has(agent) || !kind || !value || value.includes("\0")) return null;
    return {
      source: `tmux:${agent}`,
      agent,
      kind,
      value,
    };
  } catch {
    return null;
  }
}

/** Atomically write a tmux session hook mapping file (0600 file, 0700 directory). */
export async function writeTmuxSessionHook(
  record: TmuxHookSessionRecord,
  opts: TmuxHookStoreOptions = {},
): Promise<string> {
  const parsedPane = parseTmuxPaneId(record.paneId);
  if (!parsedPane) throw new Error(`Invalid tmux pane id: ${record.paneId}`);
  const dir = tmuxSessionStateDir(opts);
  const filePath = tmuxSessionFilePath(parsedPane, opts)!;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify({
    paneId: parsedPane,
    agent: record.agent,
    kind: record.kind,
    value: record.value,
    updatedAt: record.updatedAt ?? new Date().toISOString(),
    ...(record.pid !== undefined ? { pid: record.pid } : {}),
  });
  try {
    await writeFile(tmp, payload + "\n", { flag: "wx", mode: 0o600 });
    await rename(tmp, filePath);
    return filePath;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Remove a pane's tmux session hook mapping file (no-op when absent). */
export async function clearTmuxSessionHook(rawPaneId: string, opts: TmuxHookStoreOptions = {}): Promise<void> {
  const filePath = tmuxSessionFilePath(rawPaneId, opts);
  if (!filePath) return;
  await rm(filePath, { force: true }).catch(() => undefined);
}

async function hasMarkerFile(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 64 * 1024) return false;
    const text = await readFile(path, "utf8");
    return text.includes(TMUX_HOOK_MARKER);
  } catch {
    return false;
  }
}

async function dirExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function resolveEnvDir(configured: string | undefined, fallback: string, home: string): string {
  const trimmed = configured?.trim();
  return trimmed ? resolve(home, expandTilde(trimmed, home)) : fallback;
}

/**
 * Inspect installed lightweight tmux session hooks for Claude, Codex, Antigravity, and Pi.
 * Returns `IntegrationInfo[]` matching `IntegrationListResultSchema`.
 */
export async function listTmuxHookIntegrations(opts: TmuxHookStoreOptions = {}): Promise<IntegrationInfo[]> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;

  const claudeDir = resolveEnvDir(env.CLAUDE_CONFIG_DIR, join(home, ".claude"), home);
  const codexDir = resolveEnvDir(env.CODEX_HOME, join(home, ".codex"), home);
  const agyDir = resolveEnvDir(env.ANTIGRAVITY_CLI_CONFIG_DIR, join(home, ".gemini", "config"), home);
  const piDir = resolveEnvDir(env.PI_CODING_AGENT_DIR, join(home, ".pi", "agent"), home);

  const specs = [
    {
      target: "claude",
      label: "Claude Code (tmux hook)",
      command: "claude",
      dir: claudeDir,
      hookFile: join(claudeDir, "hooks", HOOK_SCRIPT_NAME),
    },
    {
      target: "codex",
      label: "Codex (tmux hook)",
      command: "codex",
      dir: codexDir,
      hookFile: join(codexDir, "hooks", HOOK_SCRIPT_NAME),
    },
    {
      target: "antigravity-cli",
      label: "Antigravity CLI (tmux hook)",
      command: "agy",
      dir: agyDir,
      hookFile: join(agyDir, "hooks", HOOK_SCRIPT_NAME),
    },
    {
      target: "pi",
      label: "Pi (tmux hook)",
      command: "pi",
      dir: piDir,
      hookFile: join(piDir, "extensions", PI_HOOK_EXT_NAME),
    },
  ];

  const results: IntegrationInfo[] = [];
  for (const spec of specs) {
    const [available, installed] = await Promise.all([dirExists(spec.dir), hasMarkerFile(spec.hookFile)]);
    results.push({
      target: spec.target,
      label: spec.label,
      command: spec.command,
      available,
      state: installed ? "current" : "not_installed",
    });
  }
  return results;
}
