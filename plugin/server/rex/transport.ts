import { execFile } from "node:child_process";
import { access, constants, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
  lookupPsTableEntryByPid,
  resolveLocalProcessTty,
  sharedPsTableCache,
  type PsTableCacheLike,
  type ResolveLocalTtyDeps,
} from "../backend/ps-table-cache.js";
import { BackendError } from "../backend/types.js";

/** Message of Rex's `BackendError("aborted", ...)`, passed to the shared `raceAbort`. */
export const REX_ABORT_MESSAGE = "rex request aborted";
export const DEFAULT_REX_TIMEOUT_MS = 5000;
export const REMOTE_REX_TIMEOUT_MS = 15_000;
export const DEFAULT_LOCAL_CACHE_TTL_MS = 1500;
export const DEFAULT_REMOTE_CACHE_TTL_MS = 15_000;
export const DEFAULT_REMOTE_COLD_WAIT_MS = 3500;
export const DEFAULT_HOST_LIST_CACHE_TTL_MS = 15_000;
export const MAX_REMOTE_STALE_FAILURES = 3;
/** Upper age bound (ms) for serving stale remote Rex snapshot/block data during background refresh or transient failures. */
export const DEFAULT_REMOTE_MAX_STALE_MS = DEFAULT_REMOTE_CACHE_TTL_MS * (MAX_REMOTE_STALE_FAILURES + 1);
export const DEFAULT_PROMPT_ENTER_DELAY_MS = 80;
export const CAPTURE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CAPTURE_MAX_LINES = 2000;
/** Default visible viewport height fallback when `source: "visible"` is requested and `terminal.size` is unavailable. */
export const DEFAULT_VISIBLE_MAX_LINES = 120;
/**
 * Bounded per-reply `max_bytes` for `com.superlogical.terminal.format` and `blob_read`.
 * Strictly under Rex's 960 KiB (983,040 B) ceiling so captures never trigger `too_large` or blow `maxBuffer`.
 */
export const REX_FORMAT_MAX_BYTES = 256 * 1024;
/** Bounded tail window read via `blob_read` when `source: "visible"` encounters a large scrollback buffer. */
export const REX_VISIBLE_TAIL_WINDOW_BYTES = 256 * 1024;
/** Bounded tail window read via `blob_read` for scrollback/recent reads on huge (up to 64 MiB) sessions. */
export const REX_CAPTURE_TAIL_WINDOW_BYTES = 512 * 1024;
/** Upper bound on sequential `blob_read` calls per `readPane` to guard against pathological servers. */
export const REX_BLOB_READ_MAX_CHUNKS = 16;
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

export interface RexBinFs {
  access: (path: string, mode?: number) => Promise<void>;
  stat: (path: string) => Promise<{ isFile(): boolean }>;
  readdir: (path: string) => Promise<string[]>;
}

export interface ResolveRexBinOptions {
  rexBin?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  isExecutable?: (candidate: string) => Promise<boolean>;
  /** Optional filesystem overrides for testing executable and case-sensitivity checks without host I/O. */
  fs?: Partial<RexBinFs>;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}

export function isEnoentBinaryError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | null;
  return Boolean(err && err.code === "ENOENT");
}

/** Exit code 4 is Rex's documented "server unreachable" status (`--autostart=false`). */
export function isRexServerUnreachable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as {
    code?: unknown;
    status?: unknown;
    killed?: unknown;
    stderr?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const causeCode = e.cause && typeof e.cause === "object" ? (e.cause as { code?: unknown }).code : undefined;
  const errCode = e.code ?? causeCode;
  if (
    e.killed === true ||
    errCode === "EACCES" ||
    errCode === "EPERM" ||
    errCode === "ETIMEDOUT"
  ) {
    return false;
  }
  if (e.code === 4 || e.status === 4) return true;
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
  if (
    msg.includes("permission denied") ||
    msg.includes("operation not permitted") ||
    msg.includes("timed out")
  ) {
    return false;
  }
  return (
    msg.includes("server unreachable") ||
    msg.includes("not running") ||
    msg.includes("no server") ||
    msg.includes("connection refused")
  );
}

export function expandHomePath(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return resolve(home, value.slice(2));
  return value;
}

/**
 * Standard installation locations for the Superlogical `rex` binary when it is not on `PATH`
 * (notably macOS `Rex.app`, which extracts its `rex` CLI under `~/Library/Application Support/com.superlogical.rex/RexServer/...`,
 * and Linux/macOS user installs in `~/.local/bin/rex`).
 *
 * Do NOT list `/Applications/Rex.app/Contents/MacOS/rex`: that directory only contains the GUI app
 * executable `Rex` (`CFBundleExecutable`), which `access(..., X_OK)` matches on case-insensitive APFS
 * and hangs when invoked with CLI flags.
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
    );
  }
  candidates.push(join(home, ".local", "bin", "rex"));
  if (platform === "darwin") {
    candidates.push("/opt/homebrew/bin/rex");
  }
  candidates.push("/usr/local/bin/rex", "/usr/bin/rex");
  return candidates;
}

async function defaultIsExecutable(
  candidate: string,
  platform: NodeJS.Platform,
  fsOverrides?: Partial<RexBinFs>,
): Promise<boolean> {
  const accessFn = fsOverrides?.access ?? ((p: string, mode?: number) => access(p, mode));
  const statFn = fsOverrides?.stat ?? ((p: string) => stat(p));
  const readdirFn = fsOverrides?.readdir ?? ((p: string) => readdir(p));
  try {
    await accessFn(candidate, constants.X_OK);
    const info = await statFn(candidate);
    if (!info.isFile()) return false;
    if (platform === "darwin") {
      // macOS APFS is case-insensitive by default; verify the on-disk directory entry matches the
      // exact filename so a differently-cased binary (e.g. GUI `Rex`) is never resolved as `rex`.
      const entries = await readdirFn(dirname(candidate));
      if (!entries.includes(basename(candidate))) return false;
    }
    return true;
  } catch {
    return false;
  }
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
  const isExec =
    options.isExecutable ?? ((candidate: string) => defaultIsExecutable(candidate, platform, options.fs));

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

export interface ReadProcArgvDeps {
  platform?: NodeJS.Platform;
  readFile?: (path: string) => Promise<Buffer>;
  psTableCache?: PsTableCacheLike;
}

export async function defaultReadProcArgv(pid: number, deps: ReadProcArgvDeps = {}): Promise<string[] | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return null;

  if (platform === "linux") {
    try {
      const raw = await (deps.readFile ?? readFile)(`/proc/${pid}/cmdline`);
      const parts = raw.toString("utf8").split("\0").filter((s) => s.length > 0);
      return parts.length > 0 ? parts : null;
    } catch {
      return null;
    }
  }

  const entry = await lookupPsTableEntryByPid(pid, deps.psTableCache ?? sharedPsTableCache);
  const argv = entry?.process.argv;
  return argv && argv.length > 0 ? [...argv] : null;
}

export function defaultReadProcTty(pid: number, deps?: ResolveLocalTtyDeps): Promise<string | null> {
  return resolveLocalProcessTty(pid, deps);
}

function abortErrorForSignal(signal: AbortSignal | undefined): BackendError {
  return signal?.reason instanceof BackendError ? signal.reason : new BackendError("aborted", REX_ABORT_MESSAGE);
}

export function defaultExecRex(getBin: () => Promise<string>, onEnoent: () => void, baseEnv: NodeJS.ProcessEnv): RexExecFn {
  return async (args, options) => {
    if (options?.signal?.aborted) {
      throw abortErrorForSignal(options.signal);
    }
    const rexBin = await getBin();
    return new Promise((resolvePromise, reject) => {
      if (options?.signal?.aborted) {
        reject(abortErrorForSignal(options.signal));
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
              reject(abortErrorForSignal(options?.signal));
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
