import { execFile } from "node:child_process";
import { homedir } from "node:os";
import type { CliVersions, RexStatus } from "../shared/rpc.js";
import { abbreviateHome, sanitizeCliVersion } from "./diagnostics.js";
import { expandHomePath, resolveRexBin } from "./rex/transport.js";

export { sanitizeCliVersion };

/** Per-CLI subprocess timeout in ms; short so a slow/hung binary never stalls `mux.diagnostics`. */
export const DEFAULT_CLI_VERSION_TIMEOUT_MS = 2_000;
/** Per-CLI stdout/stderr buffer cap in bytes. */
export const DEFAULT_CLI_VERSION_MAX_BUFFER_BYTES = 64 * 1024;
/** Default TTL (ms) for caching CLI version probe results (5 minutes). */
export const DEFAULT_CLI_VERSIONS_TTL_MS = 5 * 60_000;
const CLI_VERSIONS_CACHE_MAX_ENTRIES = 32;
const SAFE_AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const BACKEND_CLI_KEYS = ["herdrCore", "rex", "tmux"] as const;
export type BackendCliKey = (typeof BACKEND_CLI_KEYS)[number];

export interface AgentCliVersionTarget {
  /** Adapter id (e.g. from `HarnessAdapter.id`). */
  readonly id: string;
  /** Executable name or absolute path declared by the adapter. */
  readonly command: string;
  /** Primary version arguments (e.g. `["--version"]`). */
  readonly args: readonly string[];
  /** Optional fallback version args tried in order only if `args` yields `null`. */
  readonly fallbackArgs?: readonly (readonly string[])[];
}

export interface CliVersionTarget {
  /** Logical identifier (`"paseo" | "herdrCore" | "rex" | "tmux"` or an adapter id). */
  readonly id: string;
  /** Executable name or resolved absolute path. */
  readonly command: string;
  /** Fixed allowlisted version flags (e.g. `["--version"]`, `["version"]`, or `["-V"]`). */
  readonly args: readonly string[];
  /** Optional fallback version args tried in order only if `args` yields `null`. */
  readonly fallbackArgs?: readonly (readonly string[])[];
  /** Optional environment overrides applied for this probe (e.g. `{ REX_AUTOSTART: "0" }`). */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface CliVersionRunOptions {
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  timeoutMs: number;
  maxBufferBytes: number;
}

export type CliVersionRunner = (
  target: CliVersionTarget,
  options: CliVersionRunOptions,
) => Promise<string | null>;

export interface ProbeCliVersionsOptions {
  /** Environment used for PATH lookup and subprocess execution (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Home directory used for `~` expansion and home abbreviation (defaults to `os.homedir()`). */
  home?: string;
  /** Optional explicit `rex` binary setting (supports leading `~`). */
  rexBin?: string;
  /**
   * Agent CLI version probe targets declared by registered harness adapters.
   * Omit or pass empty to probe backend CLIs only.
   */
  agents?: readonly AgentCliVersionTarget[];
  /** Cache TTL in ms (defaults to 5 minutes; `0` disables caching). */
  ttlMs?: number;
  /** Per-CLI subprocess timeout in ms (defaults to 2000ms). */
  timeoutMs?: number;
  /** Per-CLI stdout/stderr buffer cap in bytes (defaults to 64 KiB). */
  maxBufferBytes?: number;
  /** Bypass cache and force fresh probes (still populates cache when `ttlMs > 0`). */
  force?: boolean;
  /** Clock in ms (for tests; defaults to `Date.now`). */
  now?: () => number;
  /** Injectable runner (for tests; defaults to the active default runner). */
  run?: CliVersionRunner;
}

interface CacheEntry {
  value: CliVersions;
  fetchedAt: number;
}

function normalizeAgentTargets(agents: readonly AgentCliVersionTarget[] | undefined): AgentCliVersionTarget[] {
  if (!agents || agents.length === 0) return [];
  const byId = new Map<string, AgentCliVersionTarget>();
  for (const agent of agents) {
    if (!agent || typeof agent.id !== "string" || !SAFE_AGENT_ID_RE.test(agent.id)) continue;
    if (typeof agent.command !== "string" || !agent.command.trim()) continue;
    if (!Array.isArray(agent.args) || agent.args.length === 0) continue;
    if (!byId.has(agent.id)) byId.set(agent.id, agent);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function cloneCliVersions(value: CliVersions): CliVersions {
  return {
    ...(value.paseo !== undefined ? { paseo: value.paseo } : {}),
    backends: { ...value.backends },
    agents: { ...value.agents },
  };
}

/**
 * Execute one allowlisted CLI version probe via `execFile` with closed stdin, short timeout, and
 * bounded stdout/stderr. Never throws; returns `null` when missing, non-zero, timed out, or blank.
 */
export async function execCliVersion(
  target: CliVersionTarget,
  options: CliVersionRunOptions,
): Promise<string | null> {
  try {
    let command = target.command;
    // For bare `rex`, also look in standard install locations (macOS Rex.app, ~/.local/bin/rex, etc.).
    if (target.id === "rex" && command === "rex") {
      const resolved = await resolveRexBin({ home: options.home, env: options.env });
      if (!resolved) return null;
      command = resolved;
    }
    const env: NodeJS.ProcessEnv = { ...options.env, ...(target.extraEnv ?? {}) };
    return await new Promise<string | null>((resolve) => {
      const child = execFile(
        command,
        [...target.args],
        {
          encoding: "utf8",
          timeout: options.timeoutMs,
          maxBuffer: options.maxBufferBytes,
          env,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            resolve(null);
            return;
          }
          const fromStdout = sanitizeCliVersion(stdout, options.home);
          if (fromStdout !== null) {
            resolve(fromStdout);
            return;
          }
          resolve(sanitizeCliVersion(stderr, options.home));
        },
      );
      // Close stdin immediately: some agent CLIs block waiting for EOF on piped stdin even for `--version`.
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    });
  } catch {
    return null;
  }
}

let defaultRunner: CliVersionRunner = execCliVersion;
let cachesByRunner = new WeakMap<CliVersionRunner, Map<string, CacheEntry>>();
let inFlightByRunner = new WeakMap<CliVersionRunner, Map<string, Promise<CliVersions>>>();

/**
 * Override the process-wide default CLI version runner (e.g. in test setup so unit tests never spawn
 * real CLIs). Pass `null` to restore `execCliVersion`. Clears any cached version snapshots.
 */
export function setDefaultCliVersionRunner(runner: CliVersionRunner | null): void {
  defaultRunner = runner ?? execCliVersion;
  clearCliVersionsCache();
}

/** Clear all cached CLI version probe results (for test isolation). */
export function clearCliVersionsCache(): void {
  cachesByRunner = new WeakMap();
  inFlightByRunner = new WeakMap();
}

function getRunnerCache(
  store: WeakMap<CliVersionRunner, Map<string, CacheEntry>>,
  runner: CliVersionRunner,
): Map<string, CacheEntry> {
  let map = store.get(runner);
  if (!map) {
    map = new Map();
    store.set(runner, map);
  }
  return map;
}

function getRunnerInFlight(
  store: WeakMap<CliVersionRunner, Map<string, Promise<CliVersions>>>,
  runner: CliVersionRunner,
): Map<string, Promise<CliVersions>> {
  let map = store.get(runner);
  if (!map) {
    map = new Map();
    store.set(runner, map);
  }
  return map;
}

function writeCacheEntry(
  cache: Map<string, CacheEntry>,
  key: string,
  value: CliVersions,
  ttlMs: number,
  clock: () => number,
): void {
  const currentNow = clock();
  if (cache.size >= CLI_VERSIONS_CACHE_MAX_ENTRIES) {
    for (const [entryKey, entry] of cache) {
      const age = currentNow - entry.fetchedAt;
      if (age < 0 || age >= ttlMs) cache.delete(entryKey);
    }
    if (cache.size >= CLI_VERSIONS_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  cache.set(key, { value: cloneCliVersions(value), fetchedAt: currentNow });
}

function buildRexVersionTarget(command: string): CliVersionTarget {
  return {
    id: "rex",
    command,
    // Same no-autostart guard RexClient puts on every call (flag + env): a diagnostics probe must never start Rex.
    args: ["--autostart=false", "version"],
    fallbackArgs: [["--autostart=false", "--version"]],
    extraEnv: { REX_AUTOSTART: "0" },
  };
}

async function runCliTargetWithFallback(
  target: CliVersionTarget,
  runner: CliVersionRunner,
  runOpts: CliVersionRunOptions,
): Promise<string | null> {
  const attempt = async (args: readonly string[]): Promise<string | null> => {
    try {
      return sanitizeCliVersion(await runner({ ...target, args }, runOpts), runOpts.home);
    } catch {
      return null;
    }
  };
  const primary = await attempt(target.args);
  if (primary !== null) return primary;
  for (const altArgs of target.fallbackArgs ?? []) {
    const fallback = await attempt(altArgs);
    if (fallback !== null) return fallback;
  }
  return null;
}

/**
 * Resolve the configured or auto-discovered `rex` CLI path (home-abbreviated with `~`) and probe its
 * version with `--autostart=false` + `REX_AUTOSTART=0` (never starting a Rex server).
 */
export async function probeRexBinaryStatus(options: {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  rexBin?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
  run?: CliVersionRunner;
  findRex?: (rexBin?: string) => Promise<string | null>;
} = {}): Promise<RexStatus> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_CLI_VERSION_TIMEOUT_MS);
  const maxBufferBytes = Math.max(1024, options.maxBufferBytes ?? DEFAULT_CLI_VERSION_MAX_BUFFER_BYTES);
  const runner = options.run ?? defaultRunner;
  const resolved = options.findRex
    ? await options.findRex(options.rexBin).catch(() => null)
    : await resolveRexBin({ rexBin: options.rexBin, home, env }).catch(() => null);
  if (!resolved) return { resolvedPath: null, version: null };
  const runOpts: CliVersionRunOptions = { env, home, timeoutMs, maxBufferBytes };
  const version = await runCliTargetWithFallback(buildRexVersionTarget(resolved), runner, runOpts);
  // If user configured an explicit path that does not run, avoid claiming it as a valid detected binary.
  if (options.rexBin?.trim() && version === null) {
    return { resolvedPath: null, version: null };
  }
  return { resolvedPath: abbreviateHome(resolved, home), version };
}

/**
 * Probe installed Paseo, backend (`herdr-core`, `rex`, `tmux`), and adapter-declared agent CLI
 * versions in parallel with bounded timeout, bounded output, home abbreviation, and TTL caching.
 * Never throws; unavailable or failing CLIs report `null`.
 */
export async function probeCliVersions(options: ProbeCliVersionsOptions = {}): Promise<CliVersions> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const explicitRex = options.rexBin?.trim() ? expandHomePath(options.rexBin.trim(), home) : "";
  const agentTargets = normalizeAgentTargets(options.agents);
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_CLI_VERSIONS_TTL_MS);
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_CLI_VERSION_TIMEOUT_MS);
  const maxBufferBytes = Math.max(1024, options.maxBufferBytes ?? DEFAULT_CLI_VERSION_MAX_BUFFER_BYTES);
  const clock = options.now ?? Date.now;
  const runner = options.run ?? defaultRunner;
  const force = Boolean(options.force);

  const agentSig = agentTargets.map((a) => `${a.id}:${a.command}:${a.args.join(" ")}`).join(",");
  const cacheKey = `${env.PATH ?? ""}\0${home}\0${explicitRex}\0${agentSig}`;
  const activeCaches = cachesByRunner;
  const activeInFlight = inFlightByRunner;

  if (!force && ttlMs > 0) {
    const cache = activeCaches.get(runner);
    const cached = cache?.get(cacheKey);
    if (cached) {
      const age = clock() - cached.fetchedAt;
      if (age >= 0 && age < ttlMs) return cloneCliVersions(cached.value);
      cache?.delete(cacheKey);
    }
    const pending = activeInFlight.get(runner)?.get(cacheKey);
    if (pending) return pending.then(cloneCliVersions);
  }

  const paseoTarget: CliVersionTarget = { id: "paseo", command: "paseo", args: ["--version"] };
  const backendTargets: readonly CliVersionTarget[] = [
    { id: "herdrCore", command: "herdr-core", args: ["--version"] },
    buildRexVersionTarget(explicitRex || "rex"),
    { id: "tmux", command: "tmux", args: ["-V"] },
  ];
  const runOpts: CliVersionRunOptions = { env, home, timeoutMs, maxBufferBytes };
  const safeRun = (target: CliVersionTarget): Promise<string | null> =>
    runCliTargetWithFallback(target, runner, runOpts);

  const runPromise = (async (): Promise<CliVersions> => {
    const [paseo, herdrCore, rex, tmux, ...agentVersions] = await Promise.all([
      safeRun(paseoTarget),
      ...backendTargets.map(safeRun),
      ...agentTargets.map(safeRun),
    ]);
    const agents: Record<string, string | null> = {};
    for (let i = 0; i < agentTargets.length; i++) {
      agents[agentTargets[i]!.id] = agentVersions[i] ?? null;
    }
    const result: CliVersions = {
      paseo: paseo ?? null,
      backends: {
        herdrCore: herdrCore ?? null,
        rex: rex ?? null,
        tmux: tmux ?? null,
      },
      agents,
    };
    if (ttlMs > 0 && activeCaches === cachesByRunner) {
      writeCacheEntry(getRunnerCache(activeCaches, runner), cacheKey, result, ttlMs, clock);
    }
    return result;
  })();

  if (!force && ttlMs > 0) {
    const inFlightMap = getRunnerInFlight(activeInFlight, runner);
    inFlightMap.set(cacheKey, runPromise);
    try {
      return cloneCliVersions(await runPromise);
    } finally {
      if (inFlightMap.get(cacheKey) === runPromise) inFlightMap.delete(cacheKey);
    }
  }
  return cloneCliVersions(await runPromise);
}
