import { HOOK_SCRIPT_NAME, PI_HOOK_EXT_NAME, STATE_DIR_NAME, TMUX_HOOK_MARKER } from "../../shared/persisted-names.js";
import { randomBytes } from "node:crypto";
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AgentSessionInfo, IntegrationInfo } from "./protocol.js";

export const MAX_HOOK_FILE_BYTES = 64 * 1024;
export const DEFAULT_HOOK_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "agy", "pi"]);

export interface HookStoreHostOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolveHookStateDirParams extends HookStoreHostOptions {
  /** Subdirectory under `<stateRoot>/<STATE_DIR_NAME>/` (e.g. `"tmux-sessions"`, `"hc-sessions"`, `"rex-sessions"`). */
  subdir: string;
  /** Optional env var overriding the directory (e.g. `"PASEO_MUX_TMUX_STATE_DIR"`). */
  envVar: string;
  /** Explicit caller override directory. */
  explicitDir?: string;
  /** When true, resolve `explicitDir` relative to `home` and expand leading `~` (matches Rex behavior). */
  resolveExplicitDir?: boolean;
}

export function expandTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
  return value;
}

/** Resolve a per-backend hook state directory with explicit override > env override > XDG_STATE_HOME > ~/.local/state. */
export function resolveHookStateDir(params: ResolveHookStateDirParams): string {
  const home = params.home ?? homedir();
  const env = params.env ?? process.env;
  if (params.explicitDir) {
    return params.resolveExplicitDir ? resolve(home, expandTilde(params.explicitDir, home)) : params.explicitDir;
  }
  const envOverride = env[params.envVar]?.trim();
  if (envOverride) return resolve(home, expandTilde(envOverride, home));
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateRoot = xdgState ? resolve(home, expandTilde(xdgState, home)) : join(home, ".local", "state");
  return join(stateRoot, STATE_DIR_NAME, params.subdir);
}

/** Strict hook session value sanitizer (used by Rex hook store). */
export function sanitizeStrictHookValue(kind: "id" | "path", raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.includes("\0") || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  if (kind === "path") {
    if (!isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes("..")) return null;
    return trimmed;
  }
  if (trimmed.startsWith("-") || trimmed.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,255}$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export interface ReadHookSessionOptions {
  /** Absolute path to the hook JSON file. */
  filePath: string;
  /** JSON key holding the pane/block/address identifier (e.g. `"paneId"`, `"blockId"`, `"address"`). */
  idField: string;
  /** Expected value of `record[idField]` (mismatched records are rejected). */
  expectedId: string;
  /** Source prefix for the returned `AgentSessionInfo.source` (e.g. `"tmux"`, `"hc"`, `"rex"`). */
  sourcePrefix: string;
  /** When set, reject records whose `agent` does not equal `expectedAgent`. */
  expectedAgent?: string | null;
  /** Set of allowed agent kinds (defaults to `DEFAULT_HOOK_AGENTS`). */
  allowedAgents?: ReadonlySet<string>;
  /** Value validator/normalizer (defaults to rejecting empty / >4096 / NUL values). */
  validateValue?: (kind: "id" | "path", raw: string) => string | null;
}

function defaultValidateHookValue(_kind: "id" | "path", raw: string): string | null {
  if (raw.length === 0 || raw.length > 4096 || raw.includes("\0")) return null;
  return raw;
}

/**
 * Safely read and validate a per-pane/per-block session hook JSON file.
 * Strictly rejects symlinks (`lstat().isFile()`), oversized files (>64 KiB), mismatched IDs/agents,
 * and invalid session values; never throws.
 */
export async function readHookSessionRecord(opts: ReadHookSessionOptions): Promise<AgentSessionInfo | null> {
  const allowedAgents = opts.allowedAgents ?? DEFAULT_HOOK_AGENTS;
  const validateValue = opts.validateValue ?? defaultValidateHookValue;
  try {
    const stat = await lstat(opts.filePath);
    if (!stat.isFile() || stat.size > MAX_HOOK_FILE_BYTES) return null;
    const raw = JSON.parse(await readFile(opts.filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (rec[opts.idField] !== opts.expectedId) return null;
    if (typeof rec.agent !== "string" || !allowedAgents.has(rec.agent)) return null;
    if (opts.expectedAgent && rec.agent !== opts.expectedAgent) return null;
    if (rec.kind !== "id" && rec.kind !== "path") return null;
    if (typeof rec.value !== "string") return null;
    const value = validateValue(rec.kind, rec.value);
    if (!value) return null;
    return {
      source: `${opts.sourcePrefix}:${rec.agent}`,
      agent: rec.agent,
      kind: rec.kind,
      value,
    };
  } catch {
    return null;
  }
}

export interface WriteHookSessionOptions {
  filePath: string;
  payload: Record<string, unknown>;
  /** Optional prefix for the atomic temp filename (defaults to hidden sibling of `filePath`). */
  tmpPrefix?: string;
}

/**
 * Atomic-write temp path for a session hook record: `<file>.<pid>-<hex>.tmp`, or `<dir>/.<tmpPrefix>-<pid>-<hex>.tmp`.
 * Uninstall cleanup (`uninstall-cleanup-core.mjs`) must recognise orphans of this exact shape.
 */
export function hookSessionTempPath(filePath: string, tmpPrefix?: string, pid: number = process.pid): string {
  const suffix = `${pid}-${randomBytes(4).toString("hex")}.tmp`;
  return tmpPrefix ? join(dirname(filePath), `.${tmpPrefix}-${suffix}`) : `${filePath}.${suffix}`;
}

/** Atomically write a session hook JSON record (`0o700` parent directory, `0o600` file via `wx` + `rename`). */
export async function writeHookSessionRecord(opts: WriteHookSessionOptions): Promise<string> {
  const dir = dirname(opts.filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = hookSessionTempPath(opts.filePath, opts.tmpPrefix);
  try {
    await writeFile(tmp, `${JSON.stringify(opts.payload)}\n`, { flag: "wx", mode: 0o600 });
    await rename(tmp, opts.filePath);
    return opts.filePath;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Remove a session hook file if present (swallowing ENOENT / unlink errors). */
export async function clearHookSessionRecord(filePath: string | null): Promise<void> {
  if (!filePath) return;
  await rm(filePath, { force: true }).catch(() => undefined);
}

async function hasMarkerFile(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > MAX_HOOK_FILE_BYTES) return false;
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
 * Inspect installed lightweight session hooks for all supported CLIs and return `IntegrationInfo[]`
 * with labels parameterized by `labelSuffix` (e.g. `"tmux hook"`, `"herdr-core"`, `"rex"`).
 */
export async function listHookIntegrations(
  labelSuffix: string,
  opts: HookStoreHostOptions = {},
): Promise<IntegrationInfo[]> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;

  const claudeDir = resolveEnvDir(env.CLAUDE_CONFIG_DIR, join(home, ".claude"), home);
  const codexDir = resolveEnvDir(env.CODEX_HOME, join(home, ".codex"), home);
  const agyDir = resolveEnvDir(env.ANTIGRAVITY_CLI_CONFIG_DIR, join(home, ".gemini", "config"), home);
  const piDir = resolveEnvDir(env.PI_CODING_AGENT_DIR, join(home, ".pi", "agent"), home);

  const specs = [
    {
      target: "claude",
      label: `Claude Code (${labelSuffix})`,
      command: "claude",
      dir: claudeDir,
      hookFile: join(claudeDir, "hooks", HOOK_SCRIPT_NAME),
    },
    {
      target: "codex",
      label: `Codex (${labelSuffix})`,
      command: "codex",
      dir: codexDir,
      hookFile: join(codexDir, "hooks", HOOK_SCRIPT_NAME),
    },
    {
      target: "antigravity-cli",
      label: `Antigravity CLI (${labelSuffix})`,
      command: "agy",
      dir: agyDir,
      hookFile: join(agyDir, "hooks", HOOK_SCRIPT_NAME),
    },
    {
      target: "pi",
      label: `Pi (${labelSuffix})`,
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
