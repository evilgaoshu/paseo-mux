import {
  HOOK_EVENTS_MARKER,
  HOOK_PID_ANCESTRY_MARKER,
  HOOK_SCRIPT_NAME,
  PI_HOOK_EXT_NAME,
  STATE_DIR_NAME,
  TMUX_HOOK_MARKER,
} from "../../shared/persisted-names.js";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createLogger, extractErrorCode } from "../log.js";
import { observability } from "../observability.js";
import type { AgentSessionInfo, IntegrationInfo, PaneProcessInfo } from "./protocol.js";

const log = createLogger("session-ref");
const HOOK_REJECT_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;

type HookRejectionReason =
  | "hook_unsafe_or_oversized"
  | "hook_invalid_json"
  | "hook_target_mismatch"
  | "hook_ancestors_mismatch"
  | "hook_invalid_value"
  | "hook_read_error";

export const MAX_HOOK_FILE_BYTES = 64 * 1024;
/** Upper bound on a record's `ancestors` list; a hook writes a short parent chain, never more. */
const MAX_HOOK_ANCESTORS = 64;
export const DEFAULT_HOOK_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "agy", "pi"]);

export interface HookStoreFsDeps {
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
  lstat?: (path: string) => Promise<{ isFile(): boolean; size: number }>;
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
}

export interface HookStoreHostOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  fs?: HookStoreFsDeps;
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
  /**
   * Pids of the pane's live foreground job (see {@link liveForegroundPids}). When given, a record carrying `ancestors`
   * is accepted only if one of them is in this set, i.e. the hook ran under the job now in the foreground. A record
   * from a process that has since exited (the pane reused by a new agent of the same kind) is ignored, so the
   * argv / pid layers decide until the new process writes its own record.
   */
  livePids?: ReadonlySet<number> | null;
}

/**
 * Pids identifying the pane's current foreground job: the process group id and every member of the group. The job
 * leader is an ancestor of every process the agent spawns (hooks included), whatever intermediate shells run them.
 * `null` when the pane reports none.
 */
export function liveForegroundPids(
  proc: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes"> | null | undefined,
): ReadonlySet<number> | null {
  if (!proc) return null;
  const pids = new Set<number>();
  const add = (pid: number | null | undefined) => {
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1) pids.add(pid);
  };
  add(proc.foreground_process_group_id);
  for (const member of proc.foreground_processes) add(member.pid);
  return pids.size > 0 ? pids : null;
}

/**
 * Parse a record's `ancestors` (the writing hook's parent chain). `undefined` when absent (hooks installed before
 * the field existed), `null` when present but malformed.
 */
function parseHookAncestors(raw: unknown): number[] | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_HOOK_ANCESTORS) return null;
  for (const pid of raw) {
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  }
  return raw as number[];
}

/**
 * Whether a record may describe the pane's current foreground job.
 * - No `ancestors` (hooks installed before the field existed; their `pid` names the hook's own short-lived shell, so
 *   it proves nothing): accepted as before. `listHookIntegrations` reports such installs as outdated.
 * - No live pids from the caller: nothing to compare against, accepted.
 * - Otherwise one ancestor must be a live foreground pid.
 */
function hookRecordMatchesLiveJob(ancestors: number[] | undefined, livePids: ReadonlySet<number> | null | undefined): boolean {
  if (ancestors === undefined || !livePids || livePids.size === 0) return true;
  return ancestors.some((pid) => livePids.has(pid));
}

function defaultValidateHookValue(_kind: "id" | "path", raw: string): string | null {
  if (raw.length === 0 || raw.length > 4096 || raw.includes("\0")) return null;
  return raw;
}

/**
 * Safely read and validate a per-pane/per-block session hook JSON file.
 * Strictly rejects symlinks (`lstat().isFile()`), oversized files (>64 KiB), mismatched IDs/agents,
 * invalid session values and records written under another foreground job (`livePids`); never throws.
 */
export async function readHookSessionRecord(opts: ReadHookSessionOptions): Promise<AgentSessionInfo | null> {
  const allowedAgents = opts.allowedAgents ?? DEFAULT_HOOK_AGENTS;
  const validateValue = opts.validateValue ?? defaultValidateHookValue;
  const reject = (reason: HookRejectionReason, errno?: string, safeAgent?: string): null => {
    observability.recordSessionRefMiss(reason);
    const agent = safeAgent ?? opts.expectedAgent ?? undefined;
    log.warn(
      "hook_session_rejected",
      {
        reason,
        id: opts.expectedId,
        ...(agent ? { agent } : {}),
        ...(errno ? { errno } : {}),
      },
      {
        key: `hook_reject:${opts.sourcePrefix}:${opts.expectedId}:${reason}:${errno ?? ""}`,
        ...HOOK_REJECT_RATE_LIMIT,
      },
    );
    return null;
  };

  let fileStat;
  try {
    fileStat = await lstat(opts.filePath);
  } catch (err) {
    if (isMissingPathError(err)) return null;
    return reject("hook_read_error", extractErrorCode(err));
  }
  if (!fileStat.isFile() || fileStat.size > MAX_HOOK_FILE_BYTES) {
    return reject("hook_unsafe_or_oversized");
  }

  let text: string;
  try {
    text = await readFile(opts.filePath, "utf8");
  } catch (err) {
    if (isMissingPathError(err)) return null;
    return reject("hook_read_error", extractErrorCode(err));
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return reject("hook_invalid_json");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return reject("hook_invalid_json");
  }
  const rec = raw as Record<string, unknown>;
  if (rec[opts.idField] !== opts.expectedId) {
    return reject("hook_target_mismatch");
  }
  if (typeof rec.agent !== "string") {
    return reject("hook_invalid_json");
  }
  if (!allowedAgents.has(rec.agent)) {
    return reject("hook_target_mismatch");
  }
  if (opts.expectedAgent && rec.agent !== opts.expectedAgent) {
    return reject("hook_target_mismatch");
  }
  if ((rec.kind !== "id" && rec.kind !== "path") || typeof rec.value !== "string") {
    return reject("hook_invalid_json", undefined, rec.agent);
  }
  const ancestors = parseHookAncestors(rec.ancestors);
  if (ancestors === null || !hookRecordMatchesLiveJob(ancestors, opts.livePids)) {
    return reject("hook_ancestors_mismatch", undefined, rec.agent);
  }
  const value = validateValue(rec.kind, rec.value);
  if (!value) {
    return reject("hook_invalid_value", undefined, rec.agent);
  }
  return {
    source: `${opts.sourcePrefix}:${rec.agent}`,
    agent: rec.agent,
    kind: rec.kind,
    value,
  };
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

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Our hook at `path`: missing, current, an older install lacking required markers (`ancestors`, or Claude lifecycle
 * events), or `unknown` on non-ENOENT fs errors.
 */
async function hookFileState(
  path: string,
  fsDeps: Pick<Required<HookStoreFsDeps>, "lstat" | "readFile">,
  requireEventsMarker = false,
): Promise<IntegrationInfo["state"]> {
  try {
    const st = await fsDeps.lstat(path);
    if (!st.isFile() || st.size > MAX_HOOK_FILE_BYTES) return "not_installed";
    const text = await fsDeps.readFile(path, "utf8");
    if (!text.includes(TMUX_HOOK_MARKER)) return "not_installed";
    if (!text.includes(HOOK_PID_ANCESTRY_MARKER)) return "outdated";
    if (requireEventsMarker && !text.includes(HOOK_EVENTS_MARKER)) return "outdated";
    return "current";
  } catch (error) {
    return isMissingPathError(error) ? "not_installed" : "unknown";
  }
}

async function dirState(
  path: string,
  statFn: Required<HookStoreFsDeps>["stat"],
): Promise<"present" | "missing" | "unknown"> {
  try {
    const st = await statFn(path);
    return st.isDirectory() ? "present" : "missing";
  } catch (error) {
    return isMissingPathError(error) ? "missing" : "unknown";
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
      requireEventsMarker: true,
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

  const fsDeps: Required<HookStoreFsDeps> = {
    stat: opts.fs?.stat ?? stat,
    lstat: opts.fs?.lstat ?? lstat,
    readFile: opts.fs?.readFile ?? ((p, enc) => readFile(p, enc)),
  };

  const results: IntegrationInfo[] = [];
  for (const spec of specs) {
    const [dir, fileState] = await Promise.all([
      dirState(spec.dir, fsDeps.stat),
      hookFileState(spec.hookFile, fsDeps, Boolean(spec.requireEventsMarker)),
    ]);
    const available = dir !== "missing";
    const state: IntegrationInfo["state"] = dir === "unknown" ? "unknown" : fileState;
    results.push({
      target: spec.target,
      label: spec.label,
      command: spec.command,
      available,
      state,
    });
  }
  return results;
}
