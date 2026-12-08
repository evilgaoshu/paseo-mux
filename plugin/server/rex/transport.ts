import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { BackendError } from "../backend/types.js";

export const DEFAULT_REX_TIMEOUT_MS = 5000;
export const REMOTE_REX_TIMEOUT_MS = 15_000;
export const DEFAULT_LOCAL_CACHE_TTL_MS = 1500;
export const DEFAULT_REMOTE_CACHE_TTL_MS = 15_000;
export const DEFAULT_REMOTE_COLD_WAIT_MS = 3500;
export const DEFAULT_HOST_LIST_CACHE_TTL_MS = 15_000;
export const MAX_REMOTE_STALE_FAILURES = 3;
export const DEFAULT_PROMPT_ENTER_DELAY_MS = 80;
export const CAPTURE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CAPTURE_MAX_LINES = 2000;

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

export interface ResolveRexBinOptions {
  rexBin?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  isExecutable?: (candidate: string) => Promise<boolean>;
}

export type RexRunServerForFn = (
  host: string | null,
  args: readonly string[],
  options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}

export function isEnoentBinaryError(error: unknown): boolean {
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

export function expandHomePath(value: string, home: string): string {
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

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolvePromise();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function defaultExecRex(getBin: () => Promise<string>, onEnoent: () => void, baseEnv: NodeJS.ProcessEnv): RexExecFn {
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

export function runRexServerFor(
  execRex: RexExecFn,
  baseEnv: NodeJS.ProcessEnv,
  host: string | null,
  args: readonly string[],
  options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  const prefix = host ? ["--autostart=false", "-S", host] : ["--autostart=false"];
  const timeoutMs = options?.timeoutMs ?? (host ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REX_TIMEOUT_MS);
  return execRex([...prefix, ...args], {
    ...options,
    timeoutMs,
    env: baseEnv,
  });
}

export async function mapConcurrent<T, R>(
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

export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

export function sanitizeBracketedText(text: string): string {
  return text.replace(/\x1b\[20[01]~|\0/g, "");
}

export function posixQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
