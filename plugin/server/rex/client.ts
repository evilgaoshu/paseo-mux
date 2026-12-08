import { dispatchBackendRequest, type BackendCapabilities, type PaneBackend } from "../backend/pane-backend.js";
import {
  buildLocalProcessIdentity,
  buildRemoteProcessIdentity,
  extractRemoteProcessToken,
  type LocalProcessIdentityReader,
} from "../backend/process-identity.js";
import { mergeSubscriptions } from "../backend/observer.js";
import { SharedObserverHub } from "../backend/observer-hub.js";
import { execFile } from "node:child_process";
import { access, constants, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BackendError, type AgentPromptParams, type BackendSubscription, type RequestOptions, type SubscriptionDescriptor } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  AgentSessionInfo,
  AgentStatus,
  IntegrationListResult,
  PaneInfo,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import { listHookIntegrations } from "../backend/hook-store.js";
import { extractSessionRefFromArgv, resolveLayeredSessionRef } from "../backend/session-ref.js";
import {
  mapAgentExecutable,
  posixQuote,
  rollupStatus,
  sanitizeBracketedText,
  stripAnsi,
} from "../backend/shell-quote.js";
import { isShellForeground } from "../shell.js";
import {
  clearRexSessionHook,
  readRexSessionHook,
  rexHookStateDir,
  rexSessionHookFilePath,
  writeRexSessionHook,
  type RexHookStoreOptions,
} from "./hooks.js";
import {
  isRexId,
  isValidRexBlockId,
  isValidRexHost,
  isValidRexSessionId,
  isValidRexUuid,
  isValidRexWindowId,
  parseRexPaneId,
  parseRexPaneTarget,
  parseRexTabId,
  parseRexTabTarget,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  type RexTarget,
} from "./ids.js";
import {
  createRexObserver,
  DEFAULT_REX_DEBOUNCE_MS,
  type RexChildProcess,
  type RexObserverSnapshot,
  type RexSpawnFn,
} from "./observer.js";

export {
  clearRexSessionHook,
  isRexId,
  isValidRexBlockId,
  isValidRexHost,
  isValidRexSessionId,
  isValidRexUuid,
  isValidRexWindowId,
  parseRexPaneId,
  parseRexPaneTarget,
  parseRexTabId,
  parseRexTabTarget,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  readRexSessionHook,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  rexHookStateDir,
  rexSessionHookFilePath,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  writeRexSessionHook,
  type RexChildProcess,
  type RexHookStoreOptions,
  type RexSpawnFn,
  type RexTarget,
};

const DEFAULT_REX_TIMEOUT_MS = 5000;
const REMOTE_REX_TIMEOUT_MS = 15_000;
const DEFAULT_LOCAL_CACHE_TTL_MS = 1500;
const DEFAULT_REMOTE_CACHE_TTL_MS = 15_000;
const DEFAULT_REMOTE_COLD_WAIT_MS = 3500;
const DEFAULT_HOST_LIST_CACHE_TTL_MS = 15_000;
const MAX_REMOTE_STALE_FAILURES = 3;
const DEFAULT_PROMPT_ENTER_DELAY_MS = 80;
const CAPTURE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_CAPTURE_MAX_LINES = 2000;
/**
 * `block.event` params up to this size go as a positional argv JSON (works on every Rex CLI); larger ones go via
 * `-` + stdin so they never hit Linux's per-argument `MAX_ARG_STRLEN` (128 KiB, `E2BIG`).
 */
export const REX_BLOCK_EVENT_ARGV_MAX_BYTES = 100 * 1024;

export type RexExecFn = (
  args: readonly string[],
  options?: {
    stdin?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
  },
) => Promise<{ stdout: string; stderr: string }>;

export interface RexClientOptions {
  /** Path or name of the Superlogical `rex` CLI binary (empty auto-discovers `PATH` and standard Rex install locations). */
  rexBin?: string;
  /** Injectable command runner for offline tests. */
  execRex?: RexExecFn;
  /** Injectable streaming event spawner for offline tests. */
  spawnRex?: RexSpawnFn;
  /** Override `~/.local/state/paseo-mux/rex-sessions` for `$REX_BLOCK` hooks. */
  hookStateDir?: string;
  /** Override home directory for tests. */
  home?: string;
  /** Override environment variables for tests. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Override platform for binary discovery tests. */
  platform?: NodeJS.Platform;
  /** Discover configured remote Rex hosts via `rex hosts list --json` (default `true`). */
  includeRemoteHosts?: boolean;
  /** Snapshot cache TTL for local host in ms (default 1500ms in production, 0ms with injected `execRex`). */
  localCacheTtlMs?: number;
  /** Snapshot cache TTL for remote hosts in ms (default 15000ms in production, 0ms with injected `execRex`). */
  remoteCacheTtlMs?: number;
  /** Max time a cold remote host refresh blocks the caller before returning cached/empty while warming in background. */
  remoteColdWaitMs?: number;
  /** Cache TTL for `rex hosts list --json` in ms (default 15000ms in production, 0ms with injected `execRex`). */
  hostListCacheTtlMs?: number;
  /** Event reconcile debounce in ms (default 80ms). */
  debounceMs?: number;
  /** Delay between paste event and Enter key on `agent.prompt` (default 80ms). */
  promptEnterDelayMs?: number;
  /** Optional `/proc/<pid>/cmdline` argv enricher (injectable for deterministic tests). */
  readProcArgv?: (pid: number) => Promise<string[] | null>;
  /** Injectable local process instance ID reader (default `/proc/<pid>/stat` or `/bin/ps`). */
  readProcessInstanceId?: LocalProcessIdentityReader;
  /** Process/PID probe table injected from the harness registry (defaults to registered probes). */
  probes?: AgentProbeTable;
}

export interface ResolveRexBinOptions {
  rexBin?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  isExecutable?: (candidate: string) => Promise<boolean>;
}

export interface RexStatusInfo {
  installed: boolean;
  running: boolean;
  version: string | null;
  sessions: number;
  blocks: number;
  diagnostic?: string;
}

interface RawRexSession {
  host: string | null;
  id: string;
  label: string;
}

interface RawRexWindow {
  host: string | null;
  id: string;
  sessionId: string;
  label: string;
  index: number;
  active: boolean;
}

interface RawRexBlock {
  host: string | null;
  id: string;
  sessionId: string;
  windowId: string;
  label: string;
  index: number;
  focused: boolean;
}

interface HostSnapshot {
  host: string | null;
  sessions: RawRexSession[];
  windows: RawRexWindow[];
  blocks: RawRexBlock[];
  panes: PaneInfo[];
  agents: AgentInfo[];
  processByPaneId: Map<string, PaneProcessInfo>;
  remoteTokenByPaneId: Map<string, string | null>;
  fetchedAt: number;
}

interface RexProgramStatus {
  app?: string | null;
  state?: string | null;
  kind?: string | null;
  title?: string | null;
  msg?: string | null;
  progress?: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}

function isEnoentBinaryError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | null;
  return Boolean(err && err.code === "ENOENT");
}

/** Exit code 4 is Rex's documented "server unreachable" status (`--autostart=false`). */
export function isRexServerUnreachable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
  if (e.code === 4 || e.status === 4) return true;
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
  return (
    msg.includes("server unreachable") ||
    msg.includes("not running") ||
    msg.includes("no server") ||
    msg.includes("connection refused")
  );
}

/**
 * Validate `rex version --json` output and reject Debian/Fedora's Perl `(R)?ex` binary collision.
 * Superlogical Rex emits JSON containing `rex_version`, `version`, or `api_version`.
 */
export function parseRexVersionJson(stdout: string): string | null {
  const parsed = asRecord(parseJsonSafe(stdout.trim()));
  if (!parsed) return null;
  const ver =
    asString(parsed.rex_version)?.trim() ||
    asString(parsed.version)?.trim() ||
    asString(parsed.cli_version)?.trim() ||
    asString(parsed.server_version)?.trim();
  if (ver) return ver;
  const apiVer = parsed.api_version;
  if (typeof apiVer === "string" && apiVer.trim()) return apiVer.trim();
  if (typeof apiVer === "number" && Number.isFinite(apiVer)) return `api-${apiVer}`;
  return null;
}

/**
 * Parse `rex hosts list --json` (or `rex api call hosts.list`) into validated, deduplicated remote host labels.
 */
export function parseRexHostsJson(stdout: string): string[] {
  const parsed = parseJsonSafe(stdout.trim());
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(asRecord(parsed)?.hosts)
      ? (asRecord(parsed)!.hosts as unknown[])
      : [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of rawList) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const hostRec = asRecord(rec.host) ?? rec;
    const label = asString(hostRec.label)?.trim();
    if (!label || !isValidRexHost(label) || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

function expandHomePath(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return resolve(home, value.slice(2));
  return value;
}

/**
 * Standard installation locations for the Superlogical `rex` binary when it is not on `PATH`
 * (notably macOS `Rex.app`, which bundles `rex` inside `~/Library/Application Support/com.superlogical.rex/RexServer/...`,
 * and Linux/macOS user installs in `~/.local/bin/rex`).
 */
export function defaultRexCandidatePaths(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push(
      join(home, "Library", "Application Support", "com.superlogical.rex", "RexServer", "CLI", "rex"),
      join(
        home,
        "Library",
        "Application Support",
        "com.superlogical.rex",
        "RexServer",
        "Versions",
        "Current",
        "Rex Server.app",
        "Contents",
        "MacOS",
        "rex",
      ),
      "/Applications/Rex.app/Contents/MacOS/rex",
    );
  }
  candidates.push(join(home, ".local", "bin", "rex"));
  if (platform === "darwin") {
    candidates.push("/opt/homebrew/bin/rex");
  }
  candidates.push("/usr/local/bin/rex", "/usr/bin/rex");
  return candidates;
}

async function defaultIsExecutable(candidate: string): Promise<boolean> {
  return access(candidate, constants.X_OK).then(() => true, () => false);
}

/**
 * Resolve the Superlogical `rex` CLI binary path:
 * 1. Explicit `rexBin` setting (with `~` expansion), never overridden.
 * 2. First executable `rex` on `env.PATH`.
 * 3. Standard install locations (`Rex.app` bundled CLI on macOS, `~/.local/bin/rex`, Homebrew, `/usr/local/bin/rex`, `/usr/bin/rex`).
 */
export async function resolveRexBin(options: ResolveRexBinOptions = {}): Promise<string | null> {
  const home = options.home ?? homedir();
  const explicit = options.rexBin?.trim();
  if (explicit) return expandHomePath(explicit, home);

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isExec = options.isExecutable ?? defaultIsExecutable;

  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (candidate: string) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    push(join(dir, "rex"));
  }
  for (const fallback of defaultRexCandidatePaths(home, platform)) {
    push(fallback);
  }

  for (const candidate of candidates) {
    if (await isExec(candidate)) return candidate;
  }
  return null;
}

/** Convert Rex's OSC 7 `file://host/path` URL (or plain path) to a local POSIX path. */
export function parseRexFileUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) return trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.hostname && url.hostname !== "localhost") {
        // `file://devbox/home/alice/repo` -> `/home/alice/repo` (decode percent-encoded UTF-8).
        return decodeURIComponent(url.pathname) || null;
      }
      return fileURLToPath(url);
    } catch {
      const withoutScheme = trimmed.replace(/^file:\/\/[^/]*/i, "");
      try {
        return decodeURIComponent(withoutScheme) || null;
      } catch {
        return withoutScheme || null;
      }
    }
  }
  return null;
}

/** Map Rex OSC 7501 `program_status` record to the backend `AgentStatus`. */
export function mapRexProgramStatus(status: RexProgramStatus | null | undefined): AgentStatus {
  const state = status?.state?.trim().toLowerCase();
  if (state === "blocked") return "blocked";
  if (state === "working") return "working";
  if (state === "done") return "done";
  if (state === "idle") return "idle";
  if (state === "error") return status?.kind ? "blocked" : "idle";
  return "unknown";
}

/** Translate the backend key names to Superlogical Rex `send-key` syntax. */
export function mapRexKeyName(key: string): string {
  const raw = key.trim();
  if (!raw) return raw;
  const lower = raw.toLowerCase();
  const parts = lower.split("+");
  const mapped = parts.map((part, idx) => {
    const isModifier = idx < parts.length - 1;
    if (isModifier) {
      if (part === "control" || part === "ctl") return "ctrl";
      if (part === "option" || part === "meta") return "alt";
      return part;
    }
    switch (part) {
      case "esc":
        return "escape";
      case "return":
      case "cr":
        return "enter";
      case "pgup":
      case "page_up":
        return "pageup";
      case "pgdn":
      case "page_down":
        return "pagedown";
      case "del":
        return "delete";
      case "bs":
        return "backspace";
      case "btab":
        return "shift+tab";
      default:
        return part;
    }
  });
  return mapped.join("+");
}

function parseProgramStatusPayload(raw: unknown): RexProgramStatus | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const chosen =
      raw.map(asRecord).find((r) => r && asString(r.state) === "blocked") ??
      raw.map(asRecord).find((r) => r && asString(r.state) === "working") ??
      raw.map(asRecord).find((r) => r && asString(r.state));
    return chosen ? extractProgramStatusRecord(chosen) : null;
  }
  const obj = asRecord(raw);
  if (!obj) return null;
  if (asString(obj.state)) return extractProgramStatusRecord(obj);
  if (obj.root) return parseProgramStatusPayload(obj.root);
  if (obj.status) return parseProgramStatusPayload(obj.status);
  if (obj.records) return parseProgramStatusPayload(obj.records);
  if (obj.record) return parseProgramStatusPayload(obj.record);
  return null;
}

function extractProgramStatusRecord(obj: Record<string, unknown>): RexProgramStatus {
  return {
    app: asString(obj.app) ?? null,
    state: asString(obj.state) ?? null,
    kind: asString(obj.kind) ?? null,
    title: asString(obj.title) ?? null,
    msg: asString(obj.msg) ?? asString(obj.message) ?? null,
    progress: asNumber(obj.progress) ?? null,
  };
}

function extractResumeArgvs(raw: unknown): string[][] {
  const out: string[][] = [];
  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      if (node.length > 0 && node.every((item) => typeof item === "string")) {
        out.push(node as string[]);
      } else {
        for (const item of node) visit(item);
      }
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    if (Array.isArray(rec.argv) && rec.argv.every((item) => typeof item === "string")) {
      out.push(rec.argv as string[]);
    }
    if (rec.record) visit(rec.record);
    if (rec.records) visit(rec.records);
    if (rec.words && typeof rec.words === "object") {
      for (const val of Object.values(rec.words as Record<string, unknown>)) visit(val);
    }
  };
  visit(raw);
  return out;
}

function parseProcessPayload(paneId: string, raw: unknown, fallbackCwd: string | null): PaneProcessInfo {
  const obj = asRecord(raw) ?? {};
  const childRaw = asRecord(obj.child);
  const fgRaw = asRecord(obj.foreground) ?? asRecord(obj.foreground_process);
  const fgPid = asNumber(fgRaw?.pid) ?? asNumber(obj.foreground_pid) ?? null;
  const shellPid = asNumber(childRaw?.pid) ?? asNumber(obj.shell_pid) ?? asNumber(obj.pid) ?? fgPid ?? null;
  const tty = asString(obj.tty) ?? null;

  const fgProcesses: PaneProcessInfo["foreground_processes"] = [];
  const pushProc = (p: Record<string, unknown>) => {
    const pid = asNumber(p.pid);
    if (pid === undefined) return;
    const explicitArgv = Array.isArray(p.argv) ? p.argv.map(String) : [];
    const argv0 = asString(p.argv0) ?? asString(p.invoked_path) ?? asString(p.path) ?? explicitArgv[0] ?? null;
    const name = asString(p.name) ?? asString(p.comm) ?? (argv0 ? basename(argv0) : "");
    const argv = explicitArgv.length > 0 ? explicitArgv : argv0 ? [argv0] : name ? [name] : [];
    fgProcesses.push({
      pid,
      name,
      argv0: argv0 ?? (name || null),
      argv,
      cmdline: asString(p.cmdline) ?? (argv.length > 0 ? argv.join(" ") : null),
      cwd: parseRexFileUrl(asString(p.cwd)) ?? asString(p.cwd) ?? fallbackCwd,
    });
  };

  if (fgRaw) pushProc(fgRaw);
  const listRaw = Array.isArray(obj.foreground_processes)
    ? obj.foreground_processes
    : Array.isArray(obj.processes)
      ? obj.processes
      : Array.isArray(obj.children)
        ? obj.children
        : [];
  for (const item of listRaw) {
    const rec = asRecord(item);
    if (rec && !fgProcesses.some((p) => p.pid === asNumber(rec.pid))) {
      pushProc(rec);
    }
  }

  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: fgPid ?? fgProcesses[0]?.pid ?? shellPid,
    tty,
    foreground_processes: fgProcesses,
  };
}

async function defaultReadProcArgv(pid: number): Promise<string[] | null> {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`);
    const parts = raw.toString("utf8").split("\0").filter((s) => s.length > 0);
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function defaultExecRex(getBin: () => Promise<string>, onEnoent: () => void, baseEnv: NodeJS.ProcessEnv): RexExecFn {
  return async (args, options) => {
    if (options?.signal?.aborted) {
      throw new BackendError("aborted", "rex request aborted");
    }
    const rexBin = await getBin();
    return new Promise((resolvePromise, reject) => {
      if (options?.signal?.aborted) {
        reject(new BackendError("aborted", "rex request aborted"));
        return;
      }
      const child = execFile(
        rexBin,
        [...args],
        {
          encoding: "utf8",
          timeout: options?.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS,
          maxBuffer: options?.maxBuffer ?? 4 * 1024 * 1024,
          signal: options?.signal,
          env: { ...baseEnv, ...(options?.env ?? {}), REX_AUTOSTART: "0" },
        },
        (error, stdout, stderr) => {
          if (error) {
            if (isAbortError(error)) {
              reject(new BackendError("aborted", "rex request aborted"));
              return;
            }
            if (isEnoentBinaryError(error)) {
              onEnoent();
            }
            const enriched = error as NodeJS.ErrnoException & { stderr?: string };
            enriched.stderr = stderr ?? "";
            reject(enriched);
            return;
          }
          resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
      if (options?.stdin !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(options.stdin);
      } else {
        child.stdin?.end();
      }
    });
  };
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function emptyHostSnapshot(host: string | null): HostSnapshot {
  return {
    host,
    sessions: [],
    windows: [],
    blocks: [],
    panes: [],
    agents: [],
    processByPaneId: new Map(),
    remoteTokenByPaneId: new Map(),
    fetchedAt: 0,
  };
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new BackendError("aborted", "rex request aborted"));
  let onAbort: (() => void) | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new BackendError("aborted", "rex request aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

interface TrackedRexBlockState {
  status: AgentStatus;
  stateChangeSeq: number;
  completionSeq: number | null;
  /** Bumped on local writes (`startAgent`, `agentPrompt`) so a stale pre-write `inspectBlock` cannot clobber post-write state. */
  writeEpoch: number;
}

/**
 * Maintains monotonic per-block `state_change_seq` and `completion_seq` counters across `inspectBlock`,
 * `agentPrompt`, and `startAgent` calls so `TurnTracker` status-evidence logic sees reliable counters on Rex
 * even if a block's PID changes or the block is reconstructed/re-inspected.
 */
class RexBlockStateTracker {
  private readonly states = new Map<string, TrackedRexBlockState>();

  writeEpochOf(paneId: string): number {
    return this.states.get(paneId)?.writeEpoch ?? 0;
  }

  observe(paneId: string, status: AgentStatus, startWriteEpoch?: number): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    if (prev && startWriteEpoch !== undefined && prev.writeEpoch !== startWriteEpoch) {
      // A local write (`agentPrompt` / `startAgent`) ran while this inspection was in flight;
      // preserve the post-write monotonic counters instead of overwriting with stale pre-write state.
      return prev;
    }

    const previousStatus: AgentStatus = prev?.status ?? "unknown";
    const statusChanged = previousStatus !== status;

    let stateChangeSeq = prev?.stateChangeSeq ?? 0;
    let completionSeq = prev?.completionSeq ?? null;

    if (statusChanged) {
      stateChangeSeq += 1;
      const completed =
        ((previousStatus === "working" || previousStatus === "blocked") && (status === "idle" || status === "done")) ||
        (previousStatus === "idle" && status === "done");
      if (completed) {
        completionSeq = stateChangeSeq;
      }
    }

    const next: TrackedRexBlockState = {
      status,
      stateChangeSeq,
      completionSeq,
      writeEpoch: prev?.writeEpoch ?? 0,
    };
    this.states.set(paneId, next);
    return next;
  }

  recordLaunch(paneId: string): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    const next: TrackedRexBlockState = {
      status: "unknown",
      stateChangeSeq: (prev?.stateChangeSeq ?? 0) + 1,
      completionSeq: prev?.completionSeq ?? null,
      writeEpoch: (prev?.writeEpoch ?? 0) + 1,
    };
    this.states.set(paneId, next);
    return next;
  }

  recordPromptSubmitted(paneId: string, minSeq = 0): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    const baseSeq = Math.max(prev?.stateChangeSeq ?? 0, minSeq);
    // Advance `stateChangeSeq` monotonically without forging `status = "working"`: `prompt.ts` reconciles
    // immediately after `agent.prompt`, before the agent's PTY emits OSC 7501 `working`. Forging `working`
    // here would cause that immediate reconcile's pre-turn `idle`/`done` read to look like `working -> idle`
    // and prematurely complete the turn.
    const next: TrackedRexBlockState = {
      status: prev?.status ?? "unknown",
      stateChangeSeq: baseSeq + 1,
      completionSeq: prev?.completionSeq ?? null,
      writeEpoch: (prev?.writeEpoch ?? 0) + 1,
    };
    this.states.set(paneId, next);
    return next;
  }
}

/**
 * Superlogical `Rex` CLI backend implementing `PaneBackendClient`.
 * Enforces `--autostart=false` + `REX_AUTOSTART=0` on every call and validates `rex version --json`
 * so Debian/Fedora Perl `(R)?ex` is never misidentified as Superlogical Rex.
 */
export class RexClient implements PaneBackend {
  private readonly explicitRexBin: string | null;
  private resolvedRexBin: string | null = null;
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly execRex: RexExecFn;
  private readonly spawnRex?: RexSpawnFn;
  private readonly hookOpts: RexHookStoreOptions;
  private readonly includeRemoteHosts: boolean;
  private readonly localCacheTtlMs: number;
  private readonly remoteCacheTtlMs: number;
  private readonly remoteColdWaitMs: number;
  private readonly hostListCacheTtlMs: number;
  private readonly debounceMs: number;
  private readonly promptEnterDelayMs: number;
  private readonly readProcArgv: (pid: number) => Promise<string[] | null>;
  private readonly readProcessInstanceId?: LocalProcessIdentityReader;
  private readonly explicitProbes?: AgentProbeTable;
  private readonly customNames = new Map<string, string | null>();
  private readonly revisionByBlock = new Map<string, number>();
  private readonly blockStates = new RexBlockStateTracker();
  private readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();
  private readonly hostSnapshots = new Map<string, HostSnapshot>();
  private readonly hostInFlight = new Map<string, Promise<HostSnapshot>>();
  /** Bumped by every write to a host so a fetch that started before the write never caches its pre-write result. */
  private readonly hostGeneration = new Map<string, number>();
  private readonly remoteFailureCount = new Map<string, number>();
  private cachedRemoteHosts: { hosts: string[]; fetchedAt: number } | null = null;
  private remoteHostsInFlight: Promise<string[]> | null = null;
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly activeSubscriptions = new Set<() => void>();
  private readonly observerHub = new SharedObserverHub();

  constructor(options: RexClientOptions = {}) {
    this.homeDir = options.home ?? homedir();
    this.platform = options.platform ?? process.platform;
    this.explicitRexBin = options.rexBin?.trim() ? expandHomePath(options.rexBin.trim(), this.homeDir) : null;
    this.baseEnv = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };
    const baseExec: RexExecFn =
      options.execRex ??
      defaultExecRex(
        () => this.resolveBin(),
        () => {
          if (!this.explicitRexBin) this.resolvedRexBin = null;
        },
        this.baseEnv,
      );
    this.execRex = (args, execOpts) => {
      const signal = this.effectiveSignal(execOpts?.signal);
      if (signal.aborted) {
        return Promise.reject(new BackendError("aborted", "rex request aborted"));
      }
      return baseExec(args, { ...execOpts, signal });
    };
    this.spawnRex = options.spawnRex;
    this.hookOpts = {
      hookStateDir: options.hookStateDir,
      home: options.home,
      env: options.env,
    };
    this.includeRemoteHosts = options.includeRemoteHosts ?? true;
    const injectedRunner = Boolean(options.execRex);
    this.localCacheTtlMs = options.localCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_LOCAL_CACHE_TTL_MS);
    this.remoteCacheTtlMs = options.remoteCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_REMOTE_CACHE_TTL_MS);
    this.remoteColdWaitMs = options.remoteColdWaitMs ?? (injectedRunner ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REMOTE_COLD_WAIT_MS);
    this.hostListCacheTtlMs = options.hostListCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_HOST_LIST_CACHE_TTL_MS);
    this.debounceMs = options.debounceMs ?? DEFAULT_REX_DEBOUNCE_MS;
    this.promptEnterDelayMs = options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS;
    this.readProcArgv = options.readProcArgv ?? (injectedRunner ? async () => null : defaultReadProcArgv);
    this.readProcessInstanceId = options.readProcessInstanceId;
    this.explicitProbes = options.probes;
  }

  private getProbes(): AgentProbeTable {
    return this.explicitProbes ?? getDefaultAgentProbes();
  }

  private effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  capabilities(_paneId?: string): BackendCapabilities {
    return {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
    };
  }

  /** Terminate all active event subscriptions and abort any in-flight or background Rex commands. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeController.abort(new BackendError("aborted", "rex client disposed"));
    this.observerHub.dispose();
    for (const close of [...this.activeSubscriptions]) {
      close();
    }
    this.activeSubscriptions.clear();
    this.customNames.clear();
    this.revisionByBlock.clear();
    this.pendingLaunches.clear();
    this.hostSnapshots.clear();
    this.hostInFlight.clear();
    this.hostGeneration.clear();
    this.remoteFailureCount.clear();
    this.cachedRemoteHosts = null;
    this.remoteHostsInFlight = null;
  }

  private pruneHostPaneMaps(host: string | null, livePaneIds: ReadonlySet<string>): void {
    const nowMs = Date.now();
    for (const key of this.customNames.keys()) {
      if (parseRexPaneTarget(key)?.host === host && !livePaneIds.has(key)) {
        this.customNames.delete(key);
      }
    }
    for (const key of this.revisionByBlock.keys()) {
      if (parseRexPaneTarget(key)?.host === host && !livePaneIds.has(key)) {
        this.revisionByBlock.delete(key);
      }
    }
    for (const [key, entry] of this.pendingLaunches) {
      if (nowMs - entry.startedAt >= 60_000 || (parseRexPaneTarget(key)?.host === host && !livePaneIds.has(key))) {
        this.pendingLaunches.delete(key);
      }
    }
  }

  private pruneRemovedRemoteHosts(liveHosts: ReadonlySet<string>): void {
    for (const key of this.hostSnapshots.keys()) {
      if (key && !liveHosts.has(key) && !this.hostInFlight.has(key)) this.hostSnapshots.delete(key);
    }
    for (const key of this.remoteFailureCount.keys()) {
      if (key && !liveHosts.has(key)) this.remoteFailureCount.delete(key);
    }
    for (const key of this.hostGeneration.keys()) {
      if (key && !liveHosts.has(key) && !this.hostInFlight.has(key)) this.hostGeneration.delete(key);
    }
    for (const map of [this.customNames, this.revisionByBlock, this.pendingLaunches] as const) {
      for (const key of map.keys()) {
        const parsedHost = parseRexPaneTarget(key)?.host;
        if (parsedHost && !liveHosts.has(parsedHost)) map.delete(key);
      }
    }
  }

  private async resolveBin(): Promise<string> {
    if (this.explicitRexBin) return this.explicitRexBin;
    if (this.resolvedRexBin) return this.resolvedRexBin;
    const found = await resolveRexBin({
      home: this.homeDir,
      env: this.baseEnv,
      platform: this.platform,
    });
    if (found) {
      this.resolvedRexBin = found;
      return found;
    }
    return "rex";
  }

  private invalidateHostCache(host: string | null): void {
    const key = host ?? "";
    this.hostSnapshots.delete(key);
    // Callers arriving after a write must not join a fetch that started before it.
    this.hostInFlight.delete(key);
    this.hostGeneration.set(key, this.generationOf(key) + 1);
    if (host) this.remoteFailureCount.delete(host);
  }

  private generationOf(key: string): number {
    return this.hostGeneration.get(key) ?? 0;
  }

  private nextRevision(paneKey: string): number {
    const next = (this.revisionByBlock.get(paneKey) ?? 0) + 1;
    this.revisionByBlock.set(paneKey, next);
    return next;
  }

  private runServerFor(
    host: string | null,
    args: readonly string[],
    options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number },
  ): Promise<{ stdout: string; stderr: string }> {
    const prefix = host ? ["--autostart=false", "-S", host] : ["--autostart=false"];
    const timeoutMs = options?.timeoutMs ?? (host ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REX_TIMEOUT_MS);
    return this.execRex([...prefix, ...args], {
      ...options,
      timeoutMs,
      env: this.baseEnv,
    });
  }

  /**
   * `rex api call block.event`: small params stay a positional JSON argument (supported by every Rex CLI);
   * params over {@link REX_BLOCK_EVENT_ARGV_MAX_BYTES} are passed as `-` + stdin to avoid `E2BIG`. A Rex CLI
   * without stdin params support fails that large call with an explicit `payload_too_large` error instead.
   */
  private async callBlockEvent(
    block: { host: string | null; sessionId: string },
    eventJson: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const bytes = Buffer.byteLength(eventJson, "utf8");
    if (bytes <= REX_BLOCK_EVENT_ARGV_MAX_BYTES) {
      await this.runServerFor(block.host, ["api", "call", "-s", block.sessionId, "block.event", eventJson], { signal });
      return;
    }
    try {
      await this.runServerFor(block.host, ["api", "call", "-s", block.sessionId, "block.event", "-"], {
        stdin: eventJson,
        signal,
      });
    } catch (error) {
      if (error instanceof BackendError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new BackendError(
        "payload_too_large",
        `Rex block.event payload is ${bytes} bytes (over ${REX_BLOCK_EVENT_ARGV_MAX_BYTES}); passing it via stdin failed, ` +
          `this rex CLI may not support stdin params for \`api call\`: ${detail}`,
      );
    }
  }

  private warmRemoteHostsInBackground(): void {
    if (this.disposed || !this.includeRemoteHosts || this.remoteCacheTtlMs <= 0) return;
    void this.rawListRemoteHosts({ signal: this.disposeController.signal })
      .then((hosts) => {
        if (this.disposed) return;
        for (const host of hosts) {
          const cached = this.hostSnapshots.get(host);
          if (!cached || Date.now() - cached.fetchedAt >= this.remoteCacheTtlMs) {
            void this.startRemoteHostFetch(host);
          }
        }
      })
      .catch(() => undefined);
  }

  /** Probe Rex installation (rejecting Perl `(R)?ex`) and live server status without autostarting. */
  async rexStatus(options: RequestOptions = {}): Promise<RexStatusInfo> {
    let version: string | null = null;
    try {
      const { stdout } = await this.execRex(["version", "--json"], {
        signal: options.signal,
        env: this.baseEnv,
      });
      version = parseRexVersionJson(stdout);
      if (!version) {
        return {
          installed: false,
          running: false,
          version: null,
          sessions: 0,
          blocks: 0,
          diagnostic: "Found non-Superlogical rex binary (expected JSON from 'rex version --json')",
        };
      }
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        blocks: 0,
        diagnostic: isEnoentBinaryError(error)
          ? "rex binary not found on PATH or standard install locations"
          : `rex version check failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    try {
      const { stdout } = await this.runServerFor(null, ["server", "status", "--json"], { signal: options.signal });
      const statusObj = asRecord(parseJsonSafe(stdout));
      const reportedSessions = asNumber(statusObj?.sessions) ?? asNumber(statusObj?.session_count);
      const reportedBlocks = asNumber(statusObj?.blocks) ?? asNumber(statusObj?.block_count);
      const localSessions = reportedSessions === undefined ? (await this.rawListSessionsFor(null, options).catch(() => [])).length : reportedSessions;
      const localBlocks = reportedBlocks === undefined ? (await this.rawListBlocksFor(null, options).catch(() => [])).length : reportedBlocks;
      let cachedRemoteSessions = 0;
      let cachedRemoteBlocks = 0;
      for (const [key, snap] of this.hostSnapshots) {
        if (!key) continue;
        cachedRemoteSessions += snap.sessions.length;
        cachedRemoteBlocks += snap.blocks.length;
      }
      this.warmRemoteHostsInBackground();
      return {
        installed: true,
        running: true,
        version: asString(statusObj?.rex_version)?.trim() || asString(statusObj?.version)?.trim() || version,
        sessions: localSessions + cachedRemoteSessions,
        blocks: localBlocks + cachedRemoteBlocks,
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (isRexServerUnreachable(error)) {
        return {
          installed: true,
          running: false,
          version,
          sessions: 0,
          blocks: 0,
          diagnostic: "Rex installed (no active Rex server running)",
        };
      }
      return {
        installed: true,
        running: false,
        version,
        sessions: 0,
        blocks: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/health probe. Throws `rex_unavailable` if Rex is not installed or stopped. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.rexStatus(options);
    if (!status.installed || !status.running) {
      throw new BackendError("rex_unavailable", status.diagnostic ?? "Rex server is unavailable");
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: cleanVer,
      protocol: 1,
      capabilities: {
        backend: "rex",
        rexVersion: status.version,
        running: status.running,
        sessions: status.sessions,
        blocks: status.blocks,
      },
    };
  }

  /** Report status of installed lightweight session hooks (Rex natively supports OSC 7501/7577 too). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listHookIntegrations("rex", {
      home: this.hookOpts.home,
      env: this.hookOpts.env,
    });
    return {
      type: "integration_list",
      integrations,
    };
  }

  /** Route a `BackendParams` request to the typed operations below. */
  async request(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<unknown> {
    return dispatchBackendRequest(this, "Rex", method, params, options);
  }

  /**
   * Push-based subscription backed by `rex --autostart=false events --all --json` (`-S <host>` for remote hosts).
   * Pane/workspace-scoped subscriptions run on their own host; unscoped ones (`pane.updated`, ...) follow every host the
   * scoped ones name, so a chat bound to a remote pane watches that host rather than the local server. With no scoped
   * subscription at all everything runs against the local server.
   */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal } = {},
  ): BackendSubscription {
    if (this.disposed) {
      const empty = (async function* () {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    }
    const signal = this.effectiveSignal(options.signal);
    const byHost = new Map<string | null, SubscriptionDescriptor[]>();
    const unscoped: SubscriptionDescriptor[] = [];
    for (const sub of subscriptions) {
      const parsed =
        (typeof sub.pane_id === "string" ? parseRexPaneTarget(sub.pane_id) : null) ??
        (typeof sub.workspace_id === "string" ? parseRexWorkspaceTarget(sub.workspace_id) : null);
      if (!parsed) {
        unscoped.push(sub);
        continue;
      }
      const list = byHost.get(parsed.host);
      if (list) list.push(sub);
      else byHost.set(parsed.host, [sub]);
    }
    if (byHost.size === 0) byHost.set(null, []);
    const streams = [...byHost].map(([server, scoped]) => this.observeHost(server, [...scoped, ...unscoped], signal));
    const merged = mergeSubscriptions(streams, signal);
    const close = () => {
      this.activeSubscriptions.delete(close);
      merged.close();
    };
    this.activeSubscriptions.add(close);
    const iterator = (async function* () {
      try {
        yield* merged;
      } finally {
        close();
      }
    })();
    return { [Symbol.asyncIterator]: () => iterator, close };
  }

  private observeHost(server: string | null, subscriptions: SubscriptionDescriptor[], signal?: AbortSignal): BackendSubscription {
    const key = server ? `host:${server}` : "local";
    return this.observerHub.subscribe(
      key,
      subscriptions,
      (upstreamSignal) =>
        createRexObserver({
          rexBin: this.explicitRexBin ?? "rex",
          resolveRexBin: this.spawnRex ? undefined : () => this.resolveBin(),
          server,
          env: this.baseEnv,
          spawnRex: this.spawnRex,
          snapshot: (snapSignal) =>
            server
              ? this.fetchHostSnapshot(server, { signal: snapSignal }).then((snap) => ({ panes: snap.panes, agents: snap.agents }))
              : this.snapshotState({ signal: snapSignal }),
          signal: upstreamSignal,
          debounceMs: this.debounceMs,
        }),
      { signal },
    );
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const snap = await this.fullSnapshot(options);

    const workspaces = snap.sessions.map((session, idx) => {
      const wsId = toRexWorkspaceId(session.id, session.host);
      const wsPanes = snap.panes.filter((p) => p.workspace_id === wsId);
      const wsWindows = snap.windows.filter((w) => w.host === session.host && w.sessionId === session.id);
      const activeWin = wsWindows.find((w) => w.active) ?? wsWindows[0];
      return {
        workspace_id: wsId,
        number: idx + 1,
        label: session.label || session.id.slice("session:".length),
        focused: wsPanes.some((p) => p.focused),
        pane_count: wsPanes.length,
        tab_count: wsWindows.length || 1,
        active_tab_id: activeWin ? toRexTabId(activeWin.id, session.host) : (wsPanes[0]?.tab_id ?? null),
        agent_status: rollupStatus(wsPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "workspace_list", workspaces };
  }

  async createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    const args = ["new"];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--json");

    const { stdout } = await this.runServerFor(null, args, { signal: options.signal });
    this.invalidateHostCache(null);
    const created = asRecord(parseJsonSafe(stdout));
    const rawSessionId = asString(created?.session_id) ?? asString(created?.id);
    if (!rawSessionId) {
      throw new BackendError("rex_error", `Unexpected 'rex new --json' output: ${stdout.trim()}`);
    }
    const sessionId = rawSessionId.startsWith("session:") ? rawSessionId : `session:${rawSessionId}`;

    const initialWindows = Array.isArray(created?.initial_windows) ? created.initial_windows : [];
    const firstInitWin = asRecord(initialWindows[0]);
    let windowId = asString(created?.window_id) ?? asString(firstInitWin?.window_id);
    let blockId =
      asString(created?.block_id) ??
      (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined) ??
      (Array.isArray(firstInitWin?.block_ids) ? asString(firstInitWin.block_ids[0]) : undefined);

    if (!windowId || !blockId) {
      const { windows, blocks } = await this.rawListSessionLayoutFor(null, sessionId, options);
      windowId = windowId ?? windows[0]?.id;
      blockId = blockId ?? blocks[0]?.id;
    }
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Created Rex session ${sessionId} without initial window/block`);
    }

    const wsId = toRexWorkspaceId(sessionId);
    const tabId = toRexTabId(windowId);
    const paneId = toRexPaneId(blockId);
    return {
      type: "workspace_created",
      workspace: { workspace_id: wsId },
      tab: { tab_id: tabId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: tabId,
        cwd: params.cwd ?? null,
        foreground_cwd: params.cwd ?? null,
      },
    };
  }

  async closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const target = parseRexWorkspaceTarget(workspaceId);
    if (!target) throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${workspaceId}`);
    await this.runServerFor(target.host, ["kill", target.id], { signal: options.signal });
    this.invalidateHostCache(target.host);
    return { type: "ok" };
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const snap = await this.fullSnapshot(options);
    const tabs = snap.windows.map((win) => {
      const wsId = toRexWorkspaceId(win.sessionId, win.host);
      const tabId = toRexTabId(win.id, win.host);
      const tabPanes = snap.panes.filter((p) => p.tab_id === tabId);
      return {
        tab_id: tabId,
        workspace_id: wsId,
        number: win.index + 1,
        label: win.label || `Window ${win.index + 1}`,
        focused: win.active || tabPanes.some((p) => p.focused),
        pane_count: tabPanes.length,
        agent_status: rollupStatus(tabPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "tab_list", tabs };
  }

  async createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    let host: string | null = null;
    let sessionId: string | null = null;
    if (params.workspaceId) {
      const target = parseRexWorkspaceTarget(params.workspaceId);
      if (!target) {
        throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${params.workspaceId}`);
      }
      host = target.host;
      sessionId = target.id;
    }
    if (!sessionId) {
      const sessions = await this.rawListSessionsFor(null, options);
      if (sessions.length === 0) {
        const created = await this.createWorkspace({ cwd: params.cwd, label: params.label ?? "paseo" }, options);
        return {
          type: "tab_created",
          tab: { tab_id: created.tab.tab_id, workspace_id: created.workspace.workspace_id },
          root_pane: created.root_pane,
        };
      }
      sessionId = sessions[0]!.id;
    }

    const args = ["window", "new", "-s", sessionId];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--focus=false", "--json");

    const { stdout } = await this.runServerFor(host, args, { signal: options.signal });
    this.invalidateHostCache(host);
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id) ?? asString(created?.id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex window new --json' output: ${stdout.trim()}`);
    }
    const wsId = toRexWorkspaceId(sessionId, host);
    const tabId = toRexTabId(windowId, host);
    const paneId = toRexPaneId(blockId, host);
    return {
      type: "tab_created",
      tab: { tab_id: tabId, workspace_id: wsId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: tabId,
        cwd: params.cwd ?? null,
        foreground_cwd: params.cwd ?? null,
      },
    };
  }

  async closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const target = parseRexTabTarget(tabId);
    if (!target) throw new BackendError("invalid_params", `Invalid Rex tab_id: ${tabId}`);
    const windows = await this.rawListWindowsFor(target.host, options);
    const match = windows.find((w) => w.id === target.id);
    if (!match) throw new BackendError("tab_not_found", `Rex window not found: ${tabId}`);
    await this.runServerFor(target.host, ["window", "close", "-s", match.sessionId, target.id], {
      signal: options.signal,
    });
    this.invalidateHostCache(target.host);
    return { type: "ok" };
  }

  async closePane(paneId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const block = await this.resolveBlockTarget(paneId, options);
    await this.runServerFor(block.host, ["block", "close", "-s", block.sessionId, block.id], {
      signal: options.signal,
    });
    const closedPaneId = toRexPaneId(block.id, block.host);
    this.customNames.delete(closedPaneId);
    this.revisionByBlock.delete(closedPaneId);
    this.pendingLaunches.delete(closedPaneId);
    this.invalidateHostCache(block.host);
    if (!block.host) {
      await clearRexSessionHook(block.id, this.hookOpts);
    }
    return { type: "ok" };
  }

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.snapshotState(options);
    return { type: "pane_list", panes };
  }

  /**
   * Live by default: identity checks (validation, restart, launch) must not see a pid that outlived an agent restart
   * by a cache TTL. Only overview reads (`cached`, e.g. cross-backend dedup probes) may use the snapshot cache.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (cached) {
      const key = target.host ?? "";
      const ttl = target.host ? this.remoteCacheTtlMs : this.localCacheTtlMs;
      const cached = this.hostSnapshots.get(key);
      if (cached && ttl > 0 && Date.now() - cached.fetchedAt < ttl) {
        const hit = cached.processByPaneId.get(paneId);
        if (hit) {
          return { type: "pane_process_info", process_info: hit };
        }
      }
    }
    const block = await this.resolveBlockTarget(paneId, options, !cached);
    const [procRaw, pwd] = await Promise.all([
      this.blockCallJson(block.host, block.sessionId, block.id, "process", options),
      this.blockCallPwd(block.host, block.sessionId, block.id, options),
    ]);
    const proc = parseProcessPayload(toRexPaneId(block.id, block.host), procRaw, pwd);
    if (!block.host) {
      await this.enrichProcessArgv(proc);
    }
    return {
      type: "pane_process_info",
      process_info: proc,
    };
  }

  async inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (target.host !== null) {
      // Remote Rex pane: NEVER read local `/proc` or run local `/bin/ps`.
      if (cached) {
        const ttl = this.remoteCacheTtlMs;
        const snap = this.hostSnapshots.get(target.host);
        if (snap && ttl > 0 && Date.now() - snap.fetchedAt < ttl) {
          const hit = snap.processByPaneId.get(paneId);
          if (hit) {
            return buildRemoteProcessIdentity({
              host: target.host,
              pid: hit.foreground_process_group_id ?? hit.shell_pid ?? null,
              tty: hit.tty ?? null,
              remoteToken: snap.remoteTokenByPaneId.get(paneId) ?? null,
              unsupportedReason: "Rex remote process API does not expose a process start-time or instance identity",
            });
          }
        }
      }
      const block = await this.resolveBlockTarget(paneId, options, !cached);
      const procRaw = await this.blockCallJson(block.host, block.sessionId, block.id, "process", options);
      const proc = parseProcessPayload(toRexPaneId(block.id, block.host), procRaw, null);
      const rawObj = asRecord(procRaw);
      const fgRaw = asRecord(rawObj?.foreground) ?? asRecord(rawObj?.foreground_process);
      const remoteToken = extractRemoteProcessToken(fgRaw);
      return buildRemoteProcessIdentity({
        host: target.host,
        pid: proc.foreground_process_group_id ?? proc.shell_pid ?? null,
        tty: proc.tty ?? null,
        remoteToken,
        unsupportedReason: "Rex remote process API does not expose a process start-time or instance identity",
      });
    }
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    const pid = proc.foreground_process_group_id ?? proc.shell_pid ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.readProcessInstanceId,
    });
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const block = await this.resolveBlockTarget(paneId, options);
    const format = params.stripAnsi === false ? "vt" : "text";
    const { stdout } = await this.runServerFor(
      block.host,
      ["capture", "-s", block.sessionId, "-b", block.id, `--format=${format}`, "--trim"],
      { signal: options.signal, maxBuffer: CAPTURE_MAX_BUFFER_BYTES },
    );
    const cleaned = params.stripAnsi === false ? stdout : stripAnsi(stdout);
    const requestedLines = params.lines && params.lines > 0
      ? Math.min(params.lines, DEFAULT_CAPTURE_MAX_LINES)
      : DEFAULT_CAPTURE_MAX_LINES;
    const allLines = cleaned.split("\n");
    const sliced = allLines.length > requestedLines ? allLines.slice(-requestedLines).join("\n") : cleaned;
    return {
      type: "pane_read",
      read: {
        pane_id: toRexPaneId(block.id, block.host),
        text: sliced,
      },
    };
  }

  async paneSendKeys(paneId: string, keys: readonly string[], options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const block = await this.resolveBlockTarget(paneId, options);
    if (!keys.length) return { type: "ok" };
    const mapped = keys.map(mapRexKeyName).filter(Boolean);
    if (!mapped.length) return { type: "ok" };
    // `--` only when needed: a key starting with `-` must not be parsed as a CLI flag; plain key lists keep the original argv.
    const separator = mapped.some((key) => key.startsWith("-")) ? ["--"] : [];
    await this.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, ...separator, ...mapped], {
      signal: options.signal,
    });
    this.invalidateHostCache(block.host);
    return { type: "ok" };
  }

  async sendText(
    paneId: string,
    text: string,
    options: RequestOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    const block = await this.resolveBlockTarget(paneId, options);
    if (!text) return { type: "ok" };
    const payload = bracketed ? sanitizeBracketedText(text) : text;
    if (!payload) return { type: "ok" };
    if (bracketed) {
      // `block.event` with `type: "paste"` delivers a genuine bracketed paste (without Enter) when the TUI enables mode 2004.
      const eventJson = JSON.stringify({
        block_id: block.id,
        event: { type: "paste", payload: { text: payload } },
      });
      await this.callBlockEvent(block, eventJson, options.signal);
      this.invalidateHostCache(block.host);
      return { type: "ok" };
    }
    // `rex send` sends exact UTF-8 text from stdin without adding a newline.
    await this.runServerFor(block.host, ["send", "-s", block.sessionId, "-b", block.id], {
      stdin: payload,
      signal: options.signal,
    });
    this.invalidateHostCache(block.host);
    return { type: "ok" };
  }

  /**
   * With `terminalId` (a session validating its bound pane) the list is read live from the pane's own host, bypassing
   * the overview cache, and a remote host that cannot be reached throws instead of yielding an empty list: an outage
   * must surface as a disconnect, never as "agent unavailable".
   */
  async agentList(options: RequestOptions = {}, terminalId?: string): Promise<AgentListResult> {
    const target = terminalId ? parseRexPaneTarget(terminalId) : null;
    if (target) return { type: "agent_list", agents: await this.liveAgentsFor(target, options) };
    const { agents } = await this.snapshotState(options);
    return { type: "agent_list", agents };
  }

  /**
   * Live agents for a validation or prompt check: the target block alone when it still holds an agent, otherwise the
   * whole host (so a moved or restarted agent can be recovered by its native ref). Never served from the cache.
   */
  private async liveAgentsFor(target: { id: string; host: string | null }, options: RequestOptions): Promise<AgentInfo[]> {
    const strict = { throwOnRemoteError: true };
    const blocks = await this.rawListBlocksFor(target.host, options, strict);
    const block = blocks.find((b) => b.id === target.id);
    if (block) {
      const item = await this.inspectBlock(block, options);
      if (item.agent) return [item.agent];
    }
    return (await this.fetchHostSnapshot(target.host, options, strict)).agents;
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const parsed = parseRexPaneTarget(target);
    const nsTarget = parsed ? toRexPaneId(parsed.id, parsed.host) : target;
    // Prompt readiness checks (working/blocked) read live state, never the overview cache.
    const agents = parsed
      ? await this.liveAgentsFor(parsed, options)
      : (await this.snapshotState(options)).agents;
    const found = agents.find(
      (a) => a.pane_id === nsTarget || a.terminal_id === nsTarget || a.name === target,
    );
    if (!found) throw new BackendError("agent_not_found", `Rex agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  async renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agent } = await this.agentGet(target, options);
    const parsed = parseRexPaneTarget(agent.pane_id);
    const trimmed = name?.trim() || null;
    this.customNames.set(agent.pane_id, trimmed);
    this.invalidateHostCache(parsed?.host ?? null);
    return { type: "agent_info", agent: { ...agent, name: trimmed, revision: this.nextRevision(agent.pane_id) } };
  }

  async startAgent(
    params: {
      name?: string;
      kind: string;
      paneId?: string;
      workspaceId?: string;
      tabId?: string;
      cwd?: string;
      args?: readonly string[];
    },
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    const extraArgs = params.args ?? [];
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f]/.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }
    const argv = mapAgentExecutable(params.kind, extraArgs, {
      backendLabel: "Rex",
      allowAliases: true,
    });

    // When `paneId` is provided (standard `launchAgent` contract), launch in-place inside that existing
    // shell block so the shell inherits login PATH and no duplicate orphan block is created.
    if (params.paneId) {
      const block = await this.resolveBlockTarget(params.paneId, options);
      const { pane, proc } = await this.inspectBlock(block, options);
      if (pane.agent !== null || !isShellForeground(proc)) {
        throw new BackendError("agent_pane_busy", `Rex block ${params.paneId} is not at an idle shell prompt`);
      }
      const paneId = toRexPaneId(block.id, block.host);
      const wsId = toRexWorkspaceId(block.sessionId, block.host);
      const tabId = toRexTabId(block.windowId, block.host);
      const agentName = params.name?.trim() || `${params.kind}-${block.id}`;
      this.customNames.set(paneId, agentName);
      const commandLine = argv.map(posixQuote).join(" ");
      await this.runServerFor(block.host, ["send", "-s", block.sessionId, "-b", block.id], {
        stdin: commandLine,
        signal: options.signal,
      });
      await this.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
        signal: options.signal,
      });
      this.pendingLaunches.set(paneId, { name: agentName, kind: params.kind, startedAt: Date.now() });
      this.invalidateHostCache(block.host);
      const seqState = this.blockStates.recordLaunch(paneId);
      const agent: AgentInfo = {
        terminal_id: paneId,
        name: agentName,
        agent: null,
        title: agentName,
        terminal_title: pane.terminal_title ?? null,
        terminal_title_stripped: pane.terminal_title_stripped ?? null,
        display_agent: params.kind,
        agent_status: "unknown",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: null,
        workspace_id: wsId,
        tab_id: tabId,
        pane_id: paneId,
        focused: block.focused,
        launch_pending: true,
        interactive_ready: false,
        state_change_seq: seqState.stateChangeSeq,
        completion_seq: seqState.completionSeq,
        cwd: pane.cwd ?? params.cwd ?? null,
        foreground_cwd: pane.foreground_cwd ?? pane.cwd ?? params.cwd ?? null,
        revision: this.nextRevision(paneId),
      };
      return { type: "agent_started", agent };
    }

    let host: string | null = null;
    let sessionId: string | null = null;
    if (params.workspaceId) {
      const wsTarget = parseRexWorkspaceTarget(params.workspaceId);
      if (wsTarget) {
        host = wsTarget.host;
        sessionId = wsTarget.id;
      }
    }
    if (!sessionId && params.tabId) {
      const tabTarget = parseRexTabTarget(params.tabId);
      if (tabTarget) {
        host = tabTarget.host;
        const wins = await this.rawListWindowsFor(host, options);
        sessionId = wins.find((w) => w.id === tabTarget.id)?.sessionId ?? null;
      }
    }
    if (!sessionId) {
      const sessions = await this.rawListSessionsFor(null, options);
      if (sessions.length > 0) {
        sessionId = sessions[0]!.id;
      } else {
        const ws = await this.createWorkspace({ cwd: params.cwd, label: "paseo" }, options);
        sessionId = parseRexWorkspaceId(ws.workspace.workspace_id)!;
      }
    }

    const args = ["run", "-s", sessionId];
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--keep-open", "--focus=false", "--json", "--", ...argv);

    const { stdout } = await this.runServerFor(host, args, { signal: options.signal });
    this.invalidateHostCache(host);
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex run --json' output: ${stdout.trim()}`);
    }

    const wsId = toRexWorkspaceId(sessionId, host);
    const tabId = toRexTabId(windowId, host);
    const paneId = toRexPaneId(blockId, host);
    if (params.name?.trim()) {
      this.customNames.set(paneId, params.name.trim());
    }
    const seqState = this.blockStates.recordLaunch(paneId);
    const agent: AgentInfo = {
      terminal_id: paneId,
      name: params.name?.trim() || null,
      agent: null,
      title: params.name?.trim() || params.kind,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: params.kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: wsId,
      tab_id: tabId,
      pane_id: paneId,
      focused: false,
      launch_pending: true,
      interactive_ready: false,
      state_change_seq: seqState.stateChangeSeq,
      completion_seq: seqState.completionSeq,
      cwd: params.cwd ?? null,
      foreground_cwd: params.cwd ?? null,
      revision: this.nextRevision(paneId),
    };
    return { type: "agent_started", agent };
  }

  async agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    const allowWorking = params.allowWorking === true;
    if (!params.text) {
      throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
    }
    const { agent } = await this.agentGet(params.target, options);
    if (!agent.agent) {
      throw new BackendError("agent_not_found", `No active coding agent in Rex pane: ${params.target}`);
    }
    if (agent.agent_status === "blocked") {
      throw new BackendError("agent_blocked", `Rex agent ${params.target} is blocked and requires interactive approval`);
    }
    if (agent.agent_status === "working" && !allowWorking) {
      throw new BackendError("agent_not_ready", `Rex agent ${params.target} is currently working`);
    }
    const block = await this.resolveBlockTarget(agent.pane_id, options);
    const eventJson = JSON.stringify({
      block_id: block.id,
      event: { type: "paste", payload: { text: sanitizeBracketedText(params.text) } },
    });
    await this.callBlockEvent(block, eventJson, options.signal);
    await sleepMs(this.promptEnterDelayMs, options.signal);
    await this.runServerFor(block.host, ["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
      signal: options.signal,
    });
    this.invalidateHostCache(block.host);
    const seqState = this.blockStates.recordPromptSubmitted(agent.pane_id, agent.state_change_seq);
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: "working",
        state_change_seq: seqState.stateChangeSeq,
        completion_seq: seqState.completionSeq,
        revision: this.nextRevision(agent.pane_id),
      },
    };
  }

  /** Capture full pane + agent snapshot across local and configured remote Rex hosts. */
  async snapshotState(options: RequestOptions = {}): Promise<RexObserverSnapshot> {
    const snap = await this.fullSnapshot(options);
    return { panes: snap.panes, agents: snap.agents };
  }

  private async fullSnapshot(options: RequestOptions): Promise<HostSnapshot> {
    const localPromise = this.getHostSnapshot(null, options);
    // Prevent unhandled rejection if `rawListRemoteHosts` aborts/throws before `localPromise` is awaited below.
    localPromise.catch(() => undefined);
    const remoteHosts = this.includeRemoteHosts ? await this.rawListRemoteHosts(options) : [];
    const [localSnap, ...remoteSnaps] = await Promise.all([
      localPromise,
      ...remoteHosts.map((host) => this.getHostSnapshot(host, options)),
    ]);
    const sessions: RawRexSession[] = [];
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();
    const remoteTokenByPaneId = new Map<string, string | null>();
    for (const snap of [localSnap, ...remoteSnaps]) {
      sessions.push(...snap.sessions);
      windows.push(...snap.windows);
      blocks.push(...snap.blocks);
      panes.push(...snap.panes);
      agents.push(...snap.agents);
      for (const [k, v] of snap.processByPaneId) processByPaneId.set(k, v);
      for (const [k, v] of snap.remoteTokenByPaneId) remoteTokenByPaneId.set(k, v);
    }
    return {
      host: null,
      sessions,
      windows,
      blocks,
      panes,
      agents,
      processByPaneId,
      remoteTokenByPaneId,
      fetchedAt: Date.now(),
    };
  }

  private startRemoteHostFetch(host: string): Promise<HostSnapshot> {
    if (this.disposed) return Promise.resolve(emptyHostSnapshot(host));
    const existing = this.hostInFlight.get(host);
    if (existing) return existing;
    const generation = this.generationOf(host);
    const promise = this.fetchHostSnapshot(host, { signal: this.disposeController.signal }, { throwOnRemoteError: true })
      .then((snap) => {
        if (this.disposed || this.generationOf(host) !== generation) return snap;
        this.remoteFailureCount.delete(host);
        if (this.remoteCacheTtlMs > 0) {
          this.hostSnapshots.set(host, snap);
        }
        return snap;
      })
      .catch(() => {
        if (this.disposed || this.generationOf(host) !== generation) return { ...emptyHostSnapshot(host), fetchedAt: Date.now() };
        const failures = (this.remoteFailureCount.get(host) ?? 0) + 1;
        this.remoteFailureCount.set(host, failures);
        const prev = this.hostSnapshots.get(host);
        if (prev && failures < MAX_REMOTE_STALE_FAILURES) {
          const preserved: HostSnapshot = { ...prev, fetchedAt: Date.now() };
          if (this.remoteCacheTtlMs > 0) {
            this.hostSnapshots.set(host, preserved);
          }
          return preserved;
        }
        const empty: HostSnapshot = { ...emptyHostSnapshot(host), fetchedAt: Date.now() };
        if (this.remoteCacheTtlMs > 0) {
          this.hostSnapshots.set(host, empty);
        } else {
          this.hostSnapshots.delete(host);
        }
        return empty;
      })
      .finally(() => {
        if (this.hostInFlight.get(host) === promise) {
          this.hostInFlight.delete(host);
        }
      });
    this.hostInFlight.set(host, promise);
    return promise;
  }

  private async getHostSnapshot(host: string | null, options: RequestOptions): Promise<HostSnapshot> {
    const effective = this.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw new BackendError("aborted", "rex request aborted");
    }
    const key = host ?? "";
    const ttl = host ? this.remoteCacheTtlMs : this.localCacheTtlMs;
    const cached = this.hostSnapshots.get(key);
    if (cached && ttl > 0 && Date.now() - cached.fetchedAt < ttl) {
      return cached;
    }

    if (host !== null) {
      const promise = this.startRemoteHostFetch(host);
      // Warm cache: stale-while-revalidate immediately so remote SSH latency never stalls overview polls.
      if (cached && ttl > 0) {
        return cached;
      }
      if (this.remoteColdWaitMs <= 0) {
        return emptyHostSnapshot(host);
      }
      // Cold cache: wait up to `remoteColdWaitMs` (or caller/dispose abort), while letting the background fetch finish warming.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<HostSnapshot>((resolveWait) => {
            timer = setTimeout(() => resolveWait(emptyHostSnapshot(host)), this.remoteColdWaitMs);
            timer.unref?.();
            if (effective.aborted) {
              resolveWait(emptyHostSnapshot(host));
              return;
            }
            onAbort = () => resolveWait(emptyHostSnapshot(host));
            effective.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (onAbort) effective.removeEventListener("abort", onAbort);
      }
    }

    let promise = this.hostInFlight.get(key);
    if (!promise) {
      // Run shared in-flight fetch without a caller-specific signal so one caller aborting cannot cancel another.
      const generation = this.generationOf(key);
      const created = this.fetchHostSnapshot(null, { signal: this.disposeController.signal })
        .then((snap) => {
          if (!this.disposed && this.localCacheTtlMs > 0 && this.generationOf(key) === generation) {
            this.hostSnapshots.set(key, snap);
          }
          return snap;
        })
        .finally(() => {
          if (this.hostInFlight.get(key) === created) {
            this.hostInFlight.delete(key);
          }
        });
      this.hostInFlight.set(key, created);
      void created.catch(() => undefined);
      promise = created;
    }
    return raceAbort(promise, effective);
  }

  private async fetchHostSnapshot(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<HostSnapshot> {
    const hostKey = host ?? "";
    const generation = this.generationOf(hostKey);
    const listingState = { ok: true };
    const sessions = await this.rawListSessionsFor(host, options, { ...behavior, listingState });
    const layouts = await mapConcurrent(sessions, host ? 2 : 6, (session) =>
      this.rawListSessionLayoutFor(host, session.id, options, { ...behavior, listingState }),
    );
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    for (const layout of layouts) {
      windows.push(...layout.windows);
      blocks.push(...layout.blocks);
    }

    const inspected = await mapConcurrent(blocks, host ? 2 : 8, async (block) => {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      return this.inspectBlock(block, options);
    });

    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();
    const remoteTokenByPaneId = new Map<string, string | null>();
    for (const item of inspected) {
      panes.push(item.pane);
      if (item.agent) agents.push(item.agent);
      processByPaneId.set(item.pane.pane_id, item.proc);
      remoteTokenByPaneId.set(item.pane.pane_id, item.remoteToken);
    }
    if (listingState.ok && this.generationOf(hostKey) === generation) {
      this.pruneHostPaneMaps(host, new Set(panes.map((p) => p.pane_id)));
    }
    return {
      host,
      sessions,
      windows,
      blocks,
      panes,
      agents,
      processByPaneId,
      remoteTokenByPaneId,
      fetchedAt: Date.now(),
    };
  }

  private async inspectBlock(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ pane: PaneInfo; agent: AgentInfo | null; proc: PaneProcessInfo; remoteToken: string | null }> {
    const paneId = toRexPaneId(block.id, block.host);
    const workspaceId = toRexWorkspaceId(block.sessionId, block.host);
    const tabId = toRexTabId(block.windowId, block.host);
    const startWriteEpoch = this.blockStates.writeEpochOf(paneId);

    const [procRaw, pwd, titleRaw, progStatusRaw] = await Promise.all([
      this.blockCallJson(block.host, block.sessionId, block.id, "process", options),
      this.blockCallPwd(block.host, block.sessionId, block.id, options),
      this.blockCallTitle(block.host, block.sessionId, block.id, options),
      this.blockCallJson(block.host, block.sessionId, block.id, "program_status", options),
    ]);

    const proc = parseProcessPayload(paneId, procRaw, pwd);
    if (!block.host) {
      await this.enrichProcessArgv(proc);
    }
    const progStatus = parseProgramStatusPayload(progStatusRaw);
    const probes = this.getProbes();
    const agentFromStatus = probes.mapAppHint(progStatus?.app);
    const agentKind = agentFromStatus ?? probes.detectFromProcess(proc);
    const status = mapRexProgramStatus(progStatus);

    let agentSession: AgentSessionInfo | null = null;
    if (agentKind) {
      agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options);
    }

    const customName = this.customNames.get(paneId) ?? null;
    const rawTitle = progStatus?.title?.trim() || progStatus?.msg?.trim() || titleRaw || block.label || null;
    const cwd = pwd ?? proc.foreground_processes[0]?.cwd ?? null;
    const fgCwd = proc.foreground_processes[0]?.cwd ?? cwd;
    const revision = this.revisionByBlock.get(paneId) ?? 1;

    const pane: PaneInfo = {
      pane_id: paneId,
      terminal_id: paneId,
      workspace_id: workspaceId,
      tab_id: tabId,
      focused: block.focused,
      number: block.index + 1,
      cwd,
      foreground_cwd: fgCwd,
      restore_error: null,
      label: customName ?? rawTitle,
      agent: agentKind,
      title: rawTitle,
      terminal_title: titleRaw,
      terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
      display_agent: agentKind,
      agent_status: status,
      state_labels: {},
      tokens: {},
      agent_session: agentSession,
      scroll: null,
      revision,
    };

    if (agentKind !== null) {
      this.pendingLaunches.delete(paneId);
    }
    const rawPending = this.pendingLaunches.get(paneId);
    const pendingLaunch =
      rawPending && Date.now() - rawPending.startedAt < 60_000
        ? rawPending
        : (rawPending ? (this.pendingLaunches.delete(paneId), undefined) : undefined);

    const effectiveStatus: AgentStatus = agentKind !== null ? status : "unknown";
    const seqState = this.blockStates.observe(paneId, effectiveStatus, startWriteEpoch);

    const agent: AgentInfo | null = agentKind
      ? {
          terminal_id: paneId,
          name: customName,
          agent: agentKind,
          title: rawTitle,
          terminal_title: titleRaw,
          terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
          display_agent: agentKind,
          agent_status: status,
          screen_detection_skipped: Boolean(progStatus?.state),
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          workspace_id: workspaceId,
          tab_id: tabId,
          pane_id: paneId,
          focused: block.focused,
          launch_pending: false,
          interactive_ready: status === "idle" || status === "done",
          state_change_seq: seqState.stateChangeSeq,
          completion_seq: seqState.completionSeq,
          cwd,
          foreground_cwd: fgCwd,
          revision,
        }
      : pendingLaunch
        ? {
            terminal_id: paneId,
            name: customName ?? pendingLaunch.name,
            agent: null,
            title: rawTitle ?? pendingLaunch.name,
            terminal_title: titleRaw,
            terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
            display_agent: pendingLaunch.kind,
            agent_status: "unknown",
            screen_detection_skipped: false,
            state_labels: {},
            tokens: {},
            agent_session: null,
            workspace_id: workspaceId,
            tab_id: tabId,
            pane_id: paneId,
            focused: block.focused,
            launch_pending: true,
            interactive_ready: false,
            state_change_seq: seqState.stateChangeSeq,
            completion_seq: seqState.completionSeq,
            cwd,
            foreground_cwd: fgCwd,
            revision,
          }
        : null;

    const rawObj = asRecord(procRaw);
    const fgRaw = asRecord(rawObj?.foreground) ?? asRecord(rawObj?.foreground_process);
    const remoteToken = block.host ? extractRemoteProcessToken(fgRaw) : null;
    return { pane, agent, proc, remoteToken };
  }

  private async resolveBlockSessionRef(
    block: RawRexBlock,
    agentKind: string,
    proc: PaneProcessInfo,
    options: RequestOptions,
  ): Promise<AgentSessionInfo | null> {
    const fgProc = proc.foreground_processes[0];
    return resolveLayeredSessionRef({
      agentKind,
      argvSourcePrefix: "rex",
      isLocal: !block.host,
      readHook: () => readRexSessionHook(block.id, agentKind, this.hookOpts),
      foregroundArgv: fgProc?.argv,
      proc,
      pidContext: { home: this.hookOpts.home, env: this.hookOpts.env },
      probes: this.getProbes(),
      readFallback: async () => {
        // Layer 4: Native OSC 7577 `program_resume_records`
        const resumeRaw = await this.blockCallJson(block.host, block.sessionId, block.id, "program_resume_records", options);
        for (const argv of extractResumeArgvs(resumeRaw)) {
          const ref = extractSessionRefFromArgv(agentKind, argv);
          if (ref) return { source: `rex:resume:${agentKind}`, agent: agentKind, ...ref };
        }
        return null;
      },
      fallbackLocalOnly: false,
    });
  }

  private async resolveBlockTarget(paneId: string, options: RequestOptions, fresh = false): Promise<RawRexBlock> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (!fresh) {
      const key = target.host ?? "";
      const ttl = target.host ? this.remoteCacheTtlMs : this.localCacheTtlMs;
      const cached = this.hostSnapshots.get(key);
      if (cached && ttl > 0 && Date.now() - cached.fetchedAt < ttl) {
        const hit = cached.blocks.find((b) => b.id === target.id);
        if (hit) return hit;
      }
    }
    const blocks = await this.rawListBlocksFor(target.host, options, { throwOnRemoteError: fresh });
    const match = blocks.find((b) => b.id === target.id);
    if (!match) throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    return match;
  }

  private async blockCallJson(
    host: string | null,
    sessionId: string,
    blockId: string,
    method: string,
    options: RequestOptions,
  ): Promise<unknown> {
    try {
      const { stdout } = await this.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, method], {
        signal: options.signal,
      });
      return parseJsonSafe(stdout);
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async blockCallPwd(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
  ): Promise<string | null> {
    try {
      const { stdout } = await this.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "pwd"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return parseRexFileUrl(parsed);
      const obj = asRecord(parsed);
      if (obj) return parseRexFileUrl(asString(obj.pwd) ?? asString(obj.url) ?? asString(obj.path));
      return parseRexFileUrl(trimmed);
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async blockCallTitle(
    host: string | null,
    sessionId: string,
    blockId: string,
    options: RequestOptions,
  ): Promise<string | null> {
    try {
      const { stdout } = await this.runServerFor(host, ["block", "call", "-s", sessionId, "-b", blockId, "title"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return parsed.trim() || null;
      const obj = asRecord(parsed);
      if (obj) return asString(obj.title)?.trim() || null;
      return trimmed;
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async rawListRemoteHosts(options: RequestOptions): Promise<string[]> {
    const effective = this.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw new BackendError("aborted", "rex request aborted");
    }
    if (this.cachedRemoteHosts && this.hostListCacheTtlMs > 0 && Date.now() - this.cachedRemoteHosts.fetchedAt < this.hostListCacheTtlMs) {
      return this.cachedRemoteHosts.hosts;
    }
    let promise = this.remoteHostsInFlight;
    if (!promise) {
      // Run shared in-flight discovery without a caller-specific signal so one caller aborting cannot cancel another.
      const created = (async () => {
        try {
          const { stdout } = await this.runServerFor(null, ["hosts", "list", "--json"], {
            signal: this.disposeController.signal,
          });
          const hosts = parseRexHostsJson(stdout);
          this.pruneRemovedRemoteHosts(new Set(hosts));
          if (!this.disposed && this.hostListCacheTtlMs > 0) {
            this.cachedRemoteHosts = { hosts, fetchedAt: Date.now() };
          }
          return hosts;
        } catch {
          return this.cachedRemoteHosts?.hosts ?? [];
        }
      })().finally(() => {
        if (this.remoteHostsInFlight === created) {
          this.remoteHostsInFlight = null;
        }
      });
      this.remoteHostsInFlight = created;
      promise = created;
    }
    return raceAbort(promise, effective);
  }

  private async rawListSessionsFor(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean; listingState?: { ok: boolean } } = {},
  ): Promise<RawRexSession[]> {
    try {
      const { stdout } = await this.runServerFor(host, ["ls", "--json"], { signal: options.signal });
      const parsed = parseJsonSafe(stdout);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.sessions)
          ? (asRecord(parsed)!.sessions as unknown[])
          : [];
      const out: RawRexSession[] = [];
      for (const item of list) {
        const rec = asRecord(item);
        if (!rec) continue;
        const rawId = asString(rec.session_id) ?? asString(rec.id);
        if (!rawId) continue;
        const id = rawId.startsWith("session:") ? rawId : `session:${rawId}`;
        if (!isValidRexSessionId(id)) continue;
        out.push({ host, id, label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "" });
      }
      return out;
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (behavior.listingState) behavior.listingState.ok = false;
      if (host !== null) {
        if (behavior.throwOnRemoteError) throw error;
        return [];
      }
      if (isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      throw error;
    }
  }

  private async enrichProcessArgv(proc: PaneProcessInfo): Promise<void> {
    const fg = proc.foreground_processes[0];
    if (!fg || (fg.argv?.length ?? 0) > 1) return;
    const fullArgv = await this.readProcArgv(fg.pid);
    if (fullArgv && fullArgv.length > 0) {
      fg.argv = fullArgv;
      fg.argv0 = fullArgv[0] ?? fg.argv0;
      fg.cmdline = fullArgv.join(" ");
    }
  }

  private parseWindowsAndEmbeddedBlocks(
    host: string | null,
    sessionId: string,
    stdout: string,
  ): { windows: RawRexWindow[]; blocks: RawRexBlock[]; hasEmbeddedLayers: boolean; focusedBlockIds: Set<string> } {
    const parsed = parseJsonSafe(stdout);
    const root = asRecord(parsed);
    const activeWindowId = asString(root?.active_window_id) ?? null;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(root?.windows)
        ? (root.windows as unknown[])
        : [];
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    const seenBlockIds = new Set<string>();
    const focusedBlockIds = new Set<string>();
    let hasEmbeddedLayers = false;

    for (let i = 0; i < list.length; i++) {
      const rec = asRecord(list[i]);
      if (!rec) continue;
      const rawId = asString(rec.window_id) ?? asString(rec.id);
      if (!rawId) continue;
      const id = rawId.startsWith("window:") ? rawId : `window:${rawId}`;
      if (!isValidRexWindowId(id)) continue;
      const focusedBlock = asString(rec.focused_block_id);
      if (focusedBlock && (!activeWindowId || id === activeWindowId)) {
        focusedBlockIds.add(focusedBlock);
      }
      windows.push({
        host,
        id,
        sessionId,
        label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "",
        index: asNumber(rec.index) ?? i,
        active: activeWindowId ? id === activeWindowId : (rec.active === true || rec.focused === true),
      });

      if (Array.isArray(rec.layers)) {
        hasEmbeddedLayers = true;
        let blockIdx = 0;
        for (const layer of rec.layers) {
          const layerRec = asRecord(layer);
          const layerBlocks = Array.isArray(layerRec?.blocks) ? (layerRec.blocks as unknown[]) : [];
          for (const item of layerBlocks) {
            const bRec = asRecord(item);
            if (!bRec) continue;
            const creator = asString(bRec.creator_name) ?? asString(bRec.creator);
            if (creator && creator !== "com.superlogical.terminal") continue;
            const rawBlockId = asString(bRec.block_id) ?? asString(bRec.id);
            if (!rawBlockId) continue;
            const blockId = rawBlockId.startsWith("block:") ? rawBlockId : `block:${rawBlockId}`;
            if (!isValidRexBlockId(blockId) || seenBlockIds.has(blockId)) continue;
            seenBlockIds.add(blockId);
            blocks.push({
              host,
              id: blockId,
              sessionId,
              windowId: id,
              label: asString(bRec.label)?.trim() ?? asString(bRec.title)?.trim() ?? "",
              index: asNumber(bRec.index) ?? blockIdx++,
              focused: focusedBlockIds.size > 0 ? focusedBlockIds.has(blockId) : (bRec.focused === true || bRec.active === true),
            });
          }
        }
      }
    }
    return { windows, blocks, hasEmbeddedLayers, focusedBlockIds };
  }

  private async rawListSessionLayoutFor(
    host: string | null,
    sessionId: string,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean; listingState?: { ok: boolean } } = {},
  ): Promise<{ windows: RawRexWindow[]; blocks: RawRexBlock[] }> {
    if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
    try {
      const winRes = await this.runServerFor(host, ["window", "ls", "-s", sessionId, "--json"], {
        signal: options.signal,
      }).catch((error) => {
        if (error instanceof BackendError && error.code === "aborted") throw error;
        if (behavior.listingState) behavior.listingState.ok = false;
        if (host !== null && behavior.throwOnRemoteError) throw error;
        return { stdout: "", stderr: "" };
      });
      const { windows, blocks, hasEmbeddedLayers, focusedBlockIds } = this.parseWindowsAndEmbeddedBlocks(
        host,
        sessionId,
        winRes.stdout,
      );
      if (hasEmbeddedLayers) {
        return { windows, blocks };
      }

      const blkRes = await this.runServerFor(host, ["block", "ls", "-s", sessionId, "--json"], {
        signal: options.signal,
      });
      const parsed = parseJsonSafe(blkRes.stdout);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.blocks)
          ? (asRecord(parsed)!.blocks as unknown[])
          : [];
      const fallbackBlocks: RawRexBlock[] = [];
      for (let i = 0; i < list.length; i++) {
        const rec = asRecord(list[i]);
        if (!rec) continue;
        const creator = asString(rec.creator_name) ?? asString(rec.creator);
        if (creator && creator !== "com.superlogical.terminal") continue;
        const rawId = asString(rec.block_id) ?? asString(rec.id);
        const rawWid = asString(rec.window_id) ?? asString(rec.windowId);
        if (!rawId || !rawWid) continue;
        const id = rawId.startsWith("block:") ? rawId : `block:${rawId}`;
        const windowId = rawWid.startsWith("window:") ? rawWid : `window:${rawWid}`;
        if (!isValidRexBlockId(id) || !isValidRexWindowId(windowId)) continue;
        fallbackBlocks.push({
          host,
          id,
          sessionId,
          windowId,
          label: asString(rec.label)?.trim() ?? asString(rec.title)?.trim() ?? "",
          index: asNumber(rec.index) ?? i,
          focused: focusedBlockIds.size > 0 ? focusedBlockIds.has(id) : (rec.focused === true || rec.active === true),
        });
      }
      return { windows, blocks: fallbackBlocks };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (behavior.listingState) behavior.listingState.ok = false;
      if (host !== null && behavior.throwOnRemoteError) throw error;
      if (host !== null || isRexServerUnreachable(error) || isEnoentBinaryError(error)) {
        return { windows: [], blocks: [] };
      }
      return { windows: [], blocks: [] };
    }
  }

  private async rawListWindowsFor(host: string | null, options: RequestOptions): Promise<RawRexWindow[]> {
    const sessions = await this.rawListSessionsFor(host, options);
    const out: RawRexWindow[] = [];
    for (const session of sessions) {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      try {
        const { stdout } = await this.runServerFor(host, ["window", "ls", "-s", session.id, "--json"], {
          signal: options.signal,
        });
        out.push(...this.parseWindowsAndEmbeddedBlocks(host, session.id, stdout).windows);
      } catch (error) {
        if (error instanceof BackendError && error.code === "aborted") throw error;
        if (host !== null || isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      }
    }
    return out;
  }

  private async rawListBlocksFor(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<RawRexBlock[]> {
    const sessions = await this.rawListSessionsFor(host, options, behavior);
    const layouts = await mapConcurrent(sessions, host ? 2 : 6, (session) =>
      this.rawListSessionLayoutFor(host, session.id, options, behavior),
    );
    return layouts.flatMap((layout) => layout.blocks);
  }
}

/** Factory creating a `RexClient` implementing `PaneBackendClient` over Superlogical `rex`. */
export function createRexClient(options: RexClientOptions = {}): RexClient {
  return new RexClient(options);
}
