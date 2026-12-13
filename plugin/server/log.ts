import { createHash } from "node:crypto";
import { basename } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Readonly<Record<string, LogValue>>;

export interface RateLimitOptions {
  key: string;
  windowMs?: number;
  maxInWindow?: number;
}

export type LogSink = (level: LogLevel, line: string) => void;

export interface LoggerOptions {
  sink?: LogSink;
  now?: () => number;
  isDebugEnabled?: (subsystem: string) => boolean;
  env?: Readonly<Record<string, string | undefined>>;
  rateLimiter?: LogRateLimiter;
}

export interface Logger {
  debug(event: string, fields?: LogFields, rateLimit?: RateLimitOptions): boolean;
  info(event: string, fields?: LogFields, rateLimit?: RateLimitOptions): boolean;
  warn(event: string, fields?: LogFields, rateLimit?: RateLimitOptions): boolean;
  error(event: string, fields?: LogFields, rateLimit?: RateLimitOptions): boolean;
  log(level: LogLevel, event: string, fields?: LogFields, rateLimit?: RateLimitOptions): boolean;
}

export const MAX_LOG_VALUE_CHARS = 80;
export const MAX_SAFE_FILENAME_CHARS = 64;
export const MAX_RATE_LIMIT_KEYS = 512;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_MAX_IN_WINDOW = 5;

const SAFE_IDENTIFIER_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const SAFE_FIELD_KEY_RE = /^[a-zA-Z0-9_.-]{1,48}$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
const REDACTED_VALUE = "[redacted]";

/** JS error class names that must never be emitted as error codes (they trip the E2E log gate). */
const FORBIDDEN_ERROR_CODES = new Set([
  "Error",
  "TypeError",
  "ReferenceError",
  "SyntaxError",
  "RangeError",
  "EvalError",
  "URIError",
  "ZodError",
]);

/** Defense-in-depth key denylist (case-insensitive substring match on field key). */
const FORBIDDEN_KEY_SUBSTRINGS = [
  "prompt",
  "text",
  "body",
  "content",
  "screen",
  "snapshot",
  "output",
  "command",
  "toolinput",
  "argv",
  "cmdline",
  "transcript",
  "excerpt",
  "title",
  "description",
  "message",
  "token",
  "secret",
  "password",
  "raw",
] as const;

interface RateLimitBucket {
  windowStart: number;
  count: number;
  suppressed: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  suppressed: number;
}

let globalRateLimitEpoch = 0;

/** Reset all default per-logger rate limit windows (intended for unit tests). */
export function resetLogRateLimitsForTests(): void {
  globalRateLimitEpoch += 1;
}

export class LogRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();
  private readonly maxKeys: number;
  private epoch: number;
  private readonly followGlobalReset: boolean;

  constructor(options: { maxKeys?: number; followGlobalReset?: boolean } = {}) {
    this.maxKeys = Math.max(1, Math.floor(options.maxKeys ?? MAX_RATE_LIMIT_KEYS));
    this.followGlobalReset = options.followGlobalReset ?? true;
    this.epoch = globalRateLimitEpoch;
  }

  private syncEpoch(): void {
    if (this.followGlobalReset && this.epoch !== globalRateLimitEpoch) {
      this.buckets.clear();
      this.epoch = globalRateLimitEpoch;
    }
  }

  check(
    key: string,
    nowMs: number,
    windowMs: number = DEFAULT_RATE_LIMIT_WINDOW_MS,
    maxInWindow: number = DEFAULT_RATE_LIMIT_MAX_IN_WINDOW,
  ): RateLimitCheckResult {
    this.syncEpoch();
    const safeWindow = Math.max(1, Math.floor(windowMs));
    const safeMax = Math.max(1, Math.floor(maxInWindow));
    const bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      this.buckets.set(key, { windowStart: nowMs, count: 1, suppressed: 0 });
      return { allowed: true, suppressed: 0 };
    }
    if (nowMs < bucket.windowStart || nowMs - bucket.windowStart >= safeWindow) {
      const prevSuppressed = bucket.suppressed;
      bucket.windowStart = nowMs;
      bucket.count = 1;
      bucket.suppressed = 0;
      return { allowed: true, suppressed: prevSuppressed };
    }
    if (bucket.count < safeMax) {
      bucket.count += 1;
      return { allowed: true, suppressed: 0 };
    }
    bucket.suppressed += 1;
    return { allowed: false, suppressed: bucket.suppressed };
  }

  reset(): void {
    this.buckets.clear();
    this.epoch = globalRateLimitEpoch;
  }

  get size(): number {
    this.syncEpoch();
    return this.buckets.size;
  }
}

function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
}

function stripControlsToSingleLine(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += text[i]!;
    }
  }
  return out;
}

function isForbiddenKey(key: string): boolean {
  const lower = key.toLowerCase();
  for (const needle of FORBIDDEN_KEY_SUBSTRINGS) {
    if (lower.includes(needle)) return true;
  }
  return false;
}

function sanitizeIdentifier(value: string, fallback: string): string {
  if (typeof value === "string" && SAFE_IDENTIFIER_RE.test(value)) return value;
  return fallback;
}

function formatStringValue(raw: string): string {
  const cleaned = stripControlsToSingleLine(stripAnsi(raw)).slice(0, MAX_LOG_VALUE_CHARS);
  if (cleaned.length === 0 || /[\s="\\]/.test(cleaned)) {
    const escaped = cleaned.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return cleaned;
}

function formatLogValue(key: string, value: LogValue): string | null {
  if (value === undefined) return null;
  if (isForbiddenKey(key)) return REDACTED_VALUE;
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  return formatStringValue(value);
}

/** Check whether debug logs are enabled for `subsystem` via `PASEO_MUX_DEBUG`. */
export function isDebugEnabledFor(
  subsystem: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.PASEO_MUX_DEBUG?.trim();
  if (!raw) return false;
  const target = subsystem.toLowerCase();
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === "1" || token === "true" || token === "*" || token === target) return true;
  }
  return false;
}

function defaultSink(level: LogLevel, line: string): void {
  // Route debug/info/warn to stdout so E2E log gates only fail on stderr (`error` level).
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function createLogger(subsystem: string, options: LoggerOptions = {}): Logger {
  const safeSubsystem = sanitizeIdentifier(subsystem, "unknown");
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? Date.now;
  const limiter = options.rateLimiter ?? new LogRateLimiter();
  const debugEnabled = options.isDebugEnabled
    ? () => options.isDebugEnabled!(safeSubsystem)
    : () => isDebugEnabledFor(safeSubsystem, options.env);

  const emit = (level: LogLevel, event: string, fields?: LogFields, rateLimit?: RateLimitOptions): boolean => {
    if (level === "debug" && !debugEnabled()) return false;

    let suppressed = 0;
    if (rateLimit) {
      const check = limiter.check(
        rateLimit.key,
        now(),
        rateLimit.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
        rateLimit.maxInWindow ?? DEFAULT_RATE_LIMIT_MAX_IN_WINDOW,
      );
      if (!check.allowed) return false;
      suppressed = check.suppressed;
    }

    const safeEvent = sanitizeIdentifier(event, "invalid_event");
    const parts: string[] = [`[paseo-mux:${safeSubsystem}]`, `level=${level}`, `event=${safeEvent}`];

    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (!SAFE_FIELD_KEY_RE.test(key)) continue;
        const formatted = formatLogValue(key, value);
        if (formatted === null) continue;
        parts.push(`${key}=${formatted}`);
      }
    }

    if (suppressed > 0) {
      parts.push(`suppressed=${suppressed}`);
    }

    sink(level, parts.join(" "));
    return true;
  };

  return {
    debug: (event, fields, rateLimit) => emit("debug", event, fields, rateLimit),
    info: (event, fields, rateLimit) => emit("info", event, fields, rateLimit),
    warn: (event, fields, rateLimit) => emit("warn", event, fields, rateLimit),
    error: (event, fields, rateLimit) => emit("error", event, fields, rateLimit),
    log: emit,
  };
}

/**
 * Privacy-safe error code extraction: returns `err.code` only when it matches the strict code
 * allowlist (excluding JS error class names), `"timeout"` / `"aborted"` for TimeoutError/AbortError,
 * or `"unknown_error"`. Never returns `err.message`.
 */
export function extractErrorCode(err: unknown): string {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; name?: unknown };
    if (
      typeof rec.code === "string" &&
      SAFE_ERROR_CODE_RE.test(rec.code) &&
      !FORBIDDEN_ERROR_CODES.has(rec.code)
    ) {
      return rec.code;
    }
    if (rec.name === "TimeoutError") return "timeout";
    if (rec.name === "AbortError") return "aborted";
  }
  return "unknown_error";
}

/** Deterministic 8-character lowercase SHA-256 hex digest for privacy-safe correlation. */
export function hashShort(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

/** Sanitized basename capped to 64 chars (never includes parent directories). */
export function safeFileName(filePath: string): string {
  if (typeof filePath !== "string" || filePath.length === 0) return "unknown";
  const normalized = filePath.replace(/\\/g, "/");
  const base = basename(normalized);
  const cleaned = stripControlsToSingleLine(stripAnsi(base)).trim().slice(0, MAX_SAFE_FILENAME_CHARS);
  if (!cleaned || cleaned === "." || cleaned === "..") return "unknown";
  return cleaned;
}
