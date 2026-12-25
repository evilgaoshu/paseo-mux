// Shared E2E runtime log gate for daemon & Playwright frontend integration suites (#192).
// IMPORTANT: Keep this module free of `playwright` imports (even `import type`) and DOM globals so
// `tsconfig.json` (`test/typecheck-boundary.test.ts`) stays strictly separated from Playwright/DOM libs.
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

export const DEFAULT_PLUGIN_ID = "paseo-mux";

/**
 * Initial threshold for failing on Paseo `ws_slow_request` warnings (Paseo itself logs any WS
 * request >= 500ms as `ws_slow_request`). Applies to interactive requests (`plugin.rpc.invoke.request`,
 * `agent.list`, `agent.send_message`, `agent.cancel`, etc.); heavy lifecycle operations use
 * `DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS`. Calibrate with `summarizeSlowRequests()` if needed.
 */
export const DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS = 2_000;

/**
 * Higher per-`requestType` `ws_slow_request` thresholds for legitimately heavy daemon operations
 * (esbuild plugin bundling/reloading and cold-start agent process spawning).
 */
export const DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS: Readonly<Record<string, number>> = {
  /** esbuild bundles server + client entries from disk. */
  "plugin.directory.install.request": 15_000,
  /** Tears down worker, re-bundles with esbuild, and restarts. */
  "plugin.reload.request": 15_000,
  /** Spawns external terminal/agent process and waits for cold-start CLI readiness. */
  "agent.create.request": 15_000,
  /** Sends SIGTERM, waits for shell settle, relaunches the agent CLI with --resume, and verifies input readiness. */
  "plugin.rpc.invoke.request:mux.agent.restart": 15_000,
  /**
   * Mux's metadata mirror for a chat waits in the daemon until a running model switch of the same chat has finished, so it
   * needs the limit of `set_agent_model_request`. Linux CI saw both end within 8 ms of each other after 2.6s (Rex).
   */
  "agent.metadata.update.request": 10_000,
  /**
   * Guarded split-paste delivery runs pre-send VT capture, live occupant check, paste, settle wait, re-capture,
   * and guarded Enter. Against real Rex CLI (each call spawns a Go subprocess), Linux & macOS CI observe 2.0-2.7s.
   */
  send_agent_message_request: 5_000,
  /**
   * A model switch may wait for a still screen, submit `/model`, and re-check process and list around every key (#615).
   * Against the real Rex CLI, Linux CI observes 2.8-3.7s.
   */
  set_agent_model_request: 10_000,
  /**
   * A permission-mode switch re-checks status, process and screen around every key and may need several keys (#589).
   * Against the real Rex CLI, Linux CI observes 2.2-2.8s for two keys.
   */
  set_agent_mode_request: 10_000,
};

export const DEFAULT_CONTEXT_RADIUS = 2;

export interface LogAllowlistContext {
  readonly source: LogSource;
  readonly origin?: string;
  readonly rule: string;
  readonly lineNumber: number;
  readonly raw: string;
  readonly detail: string;
  /** Parsed structured JSON log object when available, otherwise `null`. */
  readonly parsed: Readonly<Record<string, unknown>> | null;
  /** Parsed epoch timestamp in ms (from JSON `time` number or ISO string), or `null` when unavailable. */
  readonly timestampMs: number | null;
}

export interface LogAllowlistEntry {
  id: string;
  pattern: RegExp;
  /**
   * Optional structural predicate evaluated after `pattern` matches (e.g. exact `agentId` + timestamp window).
   * Returning `false` rejects the allowlist match so scoped entries never mask unrelated tests or sessions.
   */
  match?: (context: LogAllowlistContext) => boolean;
  /** Why this noise is benign, or link the tracking issue if tolerating a known bug. */
  reason: string;
  issue?: string;
}

export interface ScopedAgentWriteRefusalWindow {
  /** Exact Paseo `agentId` whose intentional write refusal is being audited. */
  readonly agentId: string;
  /** Epoch ms recorded right before calling `sendMessage`. */
  readonly startMs: number;
  /** Epoch ms recorded after the intentional write refusal/freeze settled. */
  readonly endMs: number;
  /**
   * Whether `"Input is suspended until the terminal backend and the bound native session are reconciled"`
   * is expected in this window (true for pre-freeze replacement writes that can land during a transient
   * disconnect-before-freeze window; false for already-frozen chats).
   */
  readonly allowSuspended?: boolean;
}

/**
 * Default daemon.log allowlist applied unless `includeDefaultAllowlist: false` is set.
 * Keep strictly limited to verified upstream Paseo sandbox noise unrelated to `paseo-mux`.
 */
export const DEFAULT_DAEMON_LOG_ALLOWLIST: readonly LogAllowlistEntry[] = [
  {
    id: "paseo_speech_runtime_shutdown_abort",
    pattern:
      /^(?=.*"(?:module|name)"\s*:\s*"speech-runtime")(?=.*(?:Model download failed|Background local speech model download failed))(?=.*(?:AbortError|ABORT_ERR)).*$/,
    reason:
      "Paseo's built-in LocalSpeechModelLibrary aborts its background local speech model download (parakeet-tdt-0.6b-v2-int8) on SIGTERM daemon shutdown in a fresh sandbox PASEO_HOME (upstream Paseo shutdown noise, unrelated to paseo-mux).",
  },
];

export type LogSource =
  | "daemon.log"
  | "daemon.out"
  | "plugin.logs"
  | "browser.pageerror"
  | "browser.console.error"
  | "browser.console.warning";

export interface LogContextLine {
  /** 1-based line number (daemon files) or 1-based entry index (plugin/browser logs). */
  lineNumber: number;
  text: string;
  isMatch: boolean;
}

export interface LogViolation {
  source: LogSource;
  /** File basename or browser page label when available. */
  origin?: string;
  rule: string;
  /** 1-based line number or entry index. */
  lineNumber: number;
  detail: string;
  /** Normalized key used to deduplicate identical lines teed to both daemon.log and daemon.out. */
  fingerprint: string;
  /** Surrounding context lines (before + match + after) for self-contained CI failure diagnostics. */
  context: LogContextLine[];
}

export interface DaemonLogGateOptions {
  /** Plugin ID whose `Plugin output` lines are audited (default: `"paseo-mux"`). */
  pluginId?: string;
  /** Fail on `ws_slow_request` entries with `durationMs > slowRequestThresholdMs` (default: 2000). */
  slowRequestThresholdMs?: number;
  /** Per-`requestType` `ws_slow_request` threshold overrides (merged over `DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS`). */
  slowRequestThresholdsByType?: Readonly<Record<string, number>>;
  /** Suppress `ws_slow_request` failures while still allowing `summarizeSlowRequests()` inspection. */
  allowSlowRequests?: boolean;
  /** Explicit documented allowlist entries for benign noise or tracked issues. */
  allowlist?: readonly LogAllowlistEntry[];
  /** Include `DEFAULT_DAEMON_LOG_ALLOWLIST` in addition to `allowlist` (default: `true`). */
  includeDefaultAllowlist?: boolean;
  /** Number of surrounding lines included before and after each violation (default: 2). */
  contextRadius?: number;
}

export interface SlowRequestRecord {
  source: "daemon.log" | "daemon.out";
  origin: string;
  lineNumber: number;
  requestType: string;
  pluginId?: string;
  method?: string;
  durationMs: number;
  inflightRequests?: number;
  daemonInflightRequests?: number;
  spannedSuspend?: boolean;
}

export interface SlowRequestSummary {
  count: number;
  maxDurationMs: number;
  overThresholdCount: number;
  thresholdMs: number;
  entries: SlowRequestRecord[];
}

export interface PluginLogEntryLike {
  sequence?: number;
  timestamp?: string;
  stream: string;
  message: string;
}

export interface PluginLogGateOptions {
  /** Require at least one `Plugin ready` entry (default: `true`). */
  requireReady?: boolean;
  /** Explicit documented allowlist entries. */
  allowlist?: readonly LogAllowlistEntry[];
  /** Additional message regexes treated as error-level failures. */
  extraErrorPatterns?: readonly RegExp[];
  /** Number of surrounding entries included before and after each violation (default: 2). */
  contextRadius?: number;
}

/** Minimal structural subset of Playwright's `ConsoleMessage` (zero `playwright` import). */
export interface ConsoleMessageLike {
  type(): string;
  text(): string;
  location?(): { url?: string; lineNumber?: number; columnNumber?: number };
}

/** Minimal structural subset of Playwright's `Page` (zero `playwright` import). */
export interface PageLike {
  on(event: "pageerror", listener: (error: Error) => void): unknown;
  on(event: "console", listener: (message: ConsoleMessageLike) => void): unknown;
}

export interface BrowserWarnDenyRule {
  id: string;
  pattern: RegExp;
}

export interface BrowserLogEntry {
  index: number;
  pageLabel: string;
  kind: "pageerror" | "console";
  consoleType?: string;
  text: string;
  location?: string;
}

export interface BrowserLogCollectorOptions {
  /** Explicit allowlist suppressing matching `pageerror` or `console.error` entries. */
  allowErrorList?: readonly LogAllowlistEntry[];
  /** Explicit allowlist suppressing matching `console.warning` entries. */
  allowWarningList?: readonly LogAllowlistEntry[];
  /** Extra `console.warning` patterns that fail the gate in addition to defaults. */
  extraWarnDenyPatterns?: readonly BrowserWarnDenyRule[];
  /** Override default `console.warning` deny rules completely (use sparingly). */
  warnDenyPatterns?: readonly BrowserWarnDenyRule[];
  /** Number of surrounding browser log entries included before and after each violation (default: 2). */
  contextRadius?: number;
}

export interface BrowserLogCollector {
  attachPage(page: PageLike, label?: string): void;
  getEntries(): readonly BrowserLogEntry[];
  getViolations(): LogViolation[];
  assertClean(): void;
}

export const DEFAULT_BROWSER_WARN_DENY_PATTERNS: readonly BrowserWarnDenyRule[] = [
  { id: "blocked_aria_hidden", pattern: /Blocked aria-hidden/i },
  { id: "raw_rpc_error_leak", pattern: /requestType=|code=handler_error/i },
  { id: "mux_reconnect_failed", pattern: /\[mux\] Reconnect failed/i },
  {
    id: "react_key_or_depth",
    pattern: /Maximum update depth exceeded|Each child in a list should have a unique "key"/i,
  },
];

const PLUGIN_ERROR_MESSAGE_RE =
  /uncaught|unhandled|ZodError|TypeError|ReferenceError|SyntaxError|Plugin failed|\[paseo-mux\] failed|\[mux-harness\].*failed|\[error\]/i;

const UNHANDLED_CRASH_RE =
  /unhandled promise rejection|uncaught exception|unhandledRejection|uncaughtException/i;

const CANCEL_AGENT_RUN_TIMEOUT_RE =
  /cancelAgentRun:.*(?:force-cancel|still active after timeout|clearing it)/i;

const NAMED_LOG_LEVELS: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  warning: 40,
  error: 50,
  fatal: 60,
};

function testRegex(pattern: RegExp, text: string): boolean {
  if (pattern.global || pattern.sticky) {
    pattern.lastIndex = 0;
  }
  return pattern.test(text);
}

function isAllowlisted(
  allowlist: readonly LogAllowlistEntry[] | undefined,
  context: LogAllowlistContext,
  ...candidates: string[]
): boolean {
  if (!allowlist || allowlist.length === 0) return false;
  for (const entry of allowlist) {
    let matchedPattern = false;
    for (const candidate of candidates) {
      if (candidate && testRegex(entry.pattern, candidate)) {
        matchedPattern = true;
        break;
      }
    }
    if (!matchedPattern) continue;
    if (entry.match && !entry.match(context)) continue;
    return true;
  }
  return false;
}

export function parseLogTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

const INTENTIONAL_SEND_FAILURE_PATTERN =
  /^(?=.*(?:Agent stream failed|Failed to send agent message))(?=.*(?:The bound native agent is unavailable; input was not sent|This conversation is read-only|Input is suspended until the terminal backend and the bound native session are reconciled)).*$/;

const SUSPENDED_INPUT_MESSAGE =
  "Input is suspended until the terminal backend and the bound native session are reconciled";

const FROZEN_OR_UNAVAILABLE_MESSAGES = [
  "The bound native agent is unavailable; input was not sent",
  "This conversation is read-only",
] as const;

/**
 * Builds a tightly scoped allowlist entry for intentional negative write-refusal tests
 * (e.g. sending a prompt to a replaced or frozen bound agent). Fails closed unless the
 * log line is a structured `daemon.error_level` send-failure entry whose `agentId` and
 * `time` fall strictly inside a recorded test window (and whose `Agent stream failed`
 * error code is `not_written`). `Input is suspended...` is only permitted inside windows
 * that explicitly opt in via `allowSuspended: true`.
 */
export function createScopedAgentWriteRefusalAllowlistEntry(options: {
  id: string;
  reason: string;
  issue?: string;
  getWindows: () => readonly ScopedAgentWriteRefusalWindow[];
}): LogAllowlistEntry {
  return {
    id: options.id,
    pattern: INTENTIONAL_SEND_FAILURE_PATTERN,
    reason: options.reason,
    ...(options.issue ? { issue: options.issue } : {}),
    match(context: LogAllowlistContext): boolean {
      if (context.rule !== "daemon.error_level") return false;
      const parsed = context.parsed;
      if (!parsed || context.timestampMs === null) return false;
      const agentId = typeof parsed.agentId === "string" ? parsed.agentId : "";
      if (!agentId) return false;
      const msg = typeof parsed.msg === "string" ? parsed.msg : "";
      const isAgentStreamFailed = msg === "Agent stream failed";
      const isSendMessageFailed = msg.startsWith("Failed to send agent message");
      if (!isAgentStreamFailed && !isSendMessageFailed) return false;

      const err = parsed.err;
      const errMessage =
        typeof err === "string"
          ? err
          : err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
            ? (err as { message: string }).message
            : "";
      if (!errMessage) return false;

      if (isAgentStreamFailed) {
        const errCode =
          err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : "";
        if (errCode !== "not_written") return false;
      }

      const isSuspended = errMessage.includes(SUSPENDED_INPUT_MESSAGE);
      const isFrozenOrUnavailable = FROZEN_OR_UNAVAILABLE_MESSAGES.some((phrase) => errMessage.includes(phrase));
      if (!isSuspended && !isFrozenOrUnavailable) return false;

      const ts = context.timestampMs;
      return options.getWindows().some(
        (win) =>
          win.agentId === agentId &&
          ts >= win.startMs &&
          ts <= win.endMs &&
          (!isSuspended || win.allowSuspended === true),
      );
    },
  };
}

function parseLogLevel(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    return NAMED_LOG_LEVELS[value.trim().toLowerCase()];
  }
  return undefined;
}

function tryParseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function splitLogLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function sliceLineContext(lines: readonly string[], matchIndex: number, radius: number): LogContextLine[] {
  const safeRadius = Math.max(0, radius);
  const start = Math.max(0, matchIndex - safeRadius);
  const end = Math.min(lines.length - 1, matchIndex + safeRadius);
  const out: LogContextLine[] = [];
  for (let i = start; i <= end; i++) {
    out.push({
      lineNumber: i + 1,
      text: lines[i] ?? "",
      isMatch: i === matchIndex,
    });
  }
  return out;
}

function isPluginMessageErrorLevel(message: string, extraPatterns?: readonly RegExp[]): boolean {
  if (PLUGIN_ERROR_MESSAGE_RE.test(message)) return true;
  if (extraPatterns?.some((re) => testRegex(re, message))) return true;
  const parsed = tryParseJsonObject(message);
  if (parsed) {
    const level = parseLogLevel(parsed.level);
    if (level !== undefined && level >= 50) return true;
  }
  return false;
}

function describeErrorField(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const rec = err as { message?: unknown; type?: unknown; code?: unknown };
    const parts: string[] = [];
    if (typeof rec.type === "string" && rec.type) parts.push(rec.type);
    if (typeof rec.code === "string" && rec.code) parts.push(`code=${rec.code}`);
    if (typeof rec.message === "string" && rec.message) parts.push(rec.message);
    if (parts.length > 0) return parts.join(": ");
  }
  return "";
}

function isRotatedDaemonLogName(name: string): boolean {
  if (name === "daemon.log") return true;
  if (name.endsWith(".gz")) return false;
  // Supports both `daemon.log.1` and `rotating-file-stream` `<timestamp>-<seq>-daemon.log`.
  return /^daemon\.log\.[^/]+$/.test(name) || /-daemon\.log$/.test(name);
}

/**
 * Extracts all `ws_slow_request` entries from daemon log text so local/CI runs can inspect
 * observed durations and calibrate `slowRequestThresholdMs`.
 */
export function extractSlowRequests(
  text: string,
  source: "daemon.log" | "daemon.out",
  origin: string = source,
): SlowRequestRecord[] {
  const lines = splitLogLines(text);
  const records: SlowRequestRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    if (!raw.includes("ws_slow_request")) continue;
    const obj = tryParseJsonObject(raw);
    if (obj && obj.msg === "ws_slow_request" && typeof obj.durationMs === "number") {
      records.push({
        source,
        origin,
        lineNumber: i + 1,
        requestType: typeof obj.requestType === "string" ? obj.requestType : "unknown",
        ...(typeof obj.pluginId === "string" ? { pluginId: obj.pluginId } : {}),
        ...(typeof obj.method === "string" ? { method: obj.method } : {}),
        durationMs: obj.durationMs,
        ...(typeof obj.inflightRequests === "number" ? { inflightRequests: obj.inflightRequests } : {}),
        ...(typeof obj.daemonInflightRequests === "number"
          ? { daemonInflightRequests: obj.daemonInflightRequests }
          : {}),
        ...(obj.spannedSuspend === true ? { spannedSuspend: true } : {}),
      });
      continue;
    }
    const durMatch = /"durationMs"\s*:\s*(\d+)|durationMs=(\d+)/.exec(raw);
    const durationMs = durMatch ? Number(durMatch[1] ?? durMatch[2]) : Number.NaN;
    if (Number.isFinite(durationMs)) {
      const reqMatch = /"requestType"\s*:\s*"([^"]+)"|requestType=(\S+)/.exec(raw);
      records.push({
        source,
        origin,
        lineNumber: i + 1,
        requestType: reqMatch?.[1] ?? reqMatch?.[2] ?? "unknown",
        durationMs,
      });
    }
  }
  return records;
}

export function summarizeSlowRequests(
  records: readonly SlowRequestRecord[],
  thresholdMs: number = DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS,
  thresholdsByType: Readonly<Record<string, number>> = DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS,
): SlowRequestSummary {
  let maxDurationMs = 0;
  let overThresholdCount = 0;
  for (const record of records) {
    if (record.durationMs > maxDurationMs) maxDurationMs = record.durationMs;
    const effectiveThresholdMs = thresholdsByType[record.requestType] ?? thresholdMs;
    if (record.durationMs > effectiveThresholdMs) overThresholdCount += 1;
  }
  return {
    count: records.length,
    maxDurationMs,
    overThresholdCount,
    thresholdMs,
    entries: [...records],
  };
}

export function auditDaemonLogText(
  text: string,
  source: "daemon.log" | "daemon.out",
  options: DaemonLogGateOptions = {},
  origin: string = source,
): LogViolation[] {
  const pluginId = options.pluginId ?? DEFAULT_PLUGIN_ID;
  const thresholdMs = options.slowRequestThresholdMs ?? DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS;
  const thresholdsByType: Readonly<Record<string, number>> = {
    ...DEFAULT_HEAVY_WS_REQUEST_THRESHOLDS_MS,
    ...options.slowRequestThresholdsByType,
  };
  const allowSlowRequests = options.allowSlowRequests ?? false;
  const includeDefaultAllowlist = options.includeDefaultAllowlist ?? true;
  const allowlist: readonly LogAllowlistEntry[] = [
    ...(includeDefaultAllowlist ? DEFAULT_DAEMON_LOG_ALLOWLIST : []),
    ...(options.allowlist ?? []),
  ];
  const radius = options.contextRadius ?? DEFAULT_CONTEXT_RADIUS;

  const lines = splitLogLines(text);
  const violations: LogViolation[] = [];

  const pushViolation = (
    lineIndex: number,
    rule: string,
    detail: string,
    parsed: Record<string, unknown> | null = null,
  ) => {
    const raw = lines[lineIndex] ?? "";
    const context: LogAllowlistContext = {
      source,
      origin,
      rule,
      lineNumber: lineIndex + 1,
      raw,
      detail,
      parsed,
      timestampMs: parsed ? parseLogTimestampMs(parsed.time) : null,
    };
    if (isAllowlisted(allowlist, context, raw, detail)) return;
    violations.push({
      source,
      origin,
      rule,
      lineNumber: lineIndex + 1,
      detail,
      fingerprint: `${rule}|${raw.trim()}`,
      context: sliceLineContext(lines, lineIndex, radius),
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    if (!raw.trim()) continue;

    const obj = tryParseJsonObject(raw);
    if (obj) {
      const msg = typeof obj.msg === "string" ? obj.msg : "";
      const level = parseLogLevel(obj.level);

      // 1. Fatal / unhandled daemon crash.
      if ((level !== undefined && level >= 60) || UNHANDLED_CRASH_RE.test(msg)) {
        const errDetail = describeErrorField(obj.err);
        pushViolation(
          i,
          "daemon.unhandled_crash",
          `${msg || `level=${String(obj.level)}`}${errDetail ? ` (${errDetail})` : ""}`,
          obj,
        );
        continue;
      }

      // 2. Provider history divergence.
      if (msg === "agent.provider_history.diverged") {
        const agentId = typeof obj.agentId === "string" ? obj.agentId : "unknown";
        const reason = typeof obj.reason === "string" ? obj.reason : "unknown";
        pushViolation(
          i,
          "daemon.provider_history_diverged",
          `agent.provider_history.diverged agentId=${agentId} reason=${reason}`,
          obj,
        );
        continue;
      }

      // 3. cancelAgentRun timeout / force-canceling / clearing it.
      if (CANCEL_AGENT_RUN_TIMEOUT_RE.test(msg)) {
        const agentId = typeof obj.agentId === "string" ? obj.agentId : "unknown";
        const kind = typeof obj.kind === "string" ? ` kind=${obj.kind}` : "";
        pushViolation(i, "daemon.cancel_agent_run_timeout", `${msg} (agentId=${agentId}${kind})`, obj);
        continue;
      }

      // 4. Slow WebSocket request exceeding effective per-requestType(:method) or default threshold.
      if (msg === "ws_slow_request") {
        const durationMs = typeof obj.durationMs === "number" ? obj.durationMs : Number.NaN;
        const reqType = typeof obj.requestType === "string" ? obj.requestType : "unknown";
        const method = typeof obj.method === "string" ? obj.method : "";
        const scopedKey = method ? `${reqType}:${method}` : "";
        const effectiveThresholdMs =
          (scopedKey ? thresholdsByType[scopedKey] : undefined) ?? thresholdsByType[reqType] ?? thresholdMs;
        if (!allowSlowRequests && Number.isFinite(durationMs) && durationMs > effectiveThresholdMs) {
          const rpcBits = [
            typeof obj.pluginId === "string" ? `pluginId=${obj.pluginId}` : "",
            method ? `method=${method}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          pushViolation(
            i,
            "daemon.ws_slow_request",
            `ws_slow_request durationMs=${durationMs} (> ${effectiveThresholdMs}ms) requestType=${reqType}${rpcBits ? ` ${rpcBits}` : ""}`,
            obj,
          );
        }
        continue;
      }

      // 5. Plugin output mirrored by Paseo's PluginRuntime (`level: 30`, `msg: "Plugin output"`).
      // Strictly filter by `pluginId` so intentional fixture plugins (e.g. `e2e-broken-plugin`) do not trip the gate.
      if (msg === "Plugin output") {
        const linePluginId = typeof obj.pluginId === "string" ? obj.pluginId : "";
        if (linePluginId !== pluginId) continue;
        const stream = typeof obj.stream === "string" ? obj.stream : "stdout";
        const message = typeof obj.message === "string" ? obj.message : "";
        if (stream === "stderr" || isPluginMessageErrorLevel(message)) {
          pushViolation(i, "daemon.plugin_error_log", `plugin=${linePluginId} stream=${stream}: ${message}`, obj);
        }
        continue;
      }

      // 6. Any daemon error-level (`level >= 50`) log line (skip other plugins if explicitly tagged with a different pluginId).
      if (level !== undefined && level >= 50) {
        if (typeof obj.pluginId === "string" && obj.pluginId.length > 0 && obj.pluginId !== pluginId) {
          continue;
        }
        const errDetail = describeErrorField(obj.err);
        pushViolation(
          i,
          "daemon.error_level",
          `level=${level} ${msg || "(no msg)"}${errDetail ? ` (${errDetail})` : ""}`,
          obj,
        );
      }
      continue;
    }

    // Non-JSON plain-text lines (e.g. raw stderr or supervisor fallback output).
    if (UNHANDLED_CRASH_RE.test(raw)) {
      pushViolation(i, "daemon.unhandled_crash", raw.trim());
    } else if (/agent\.provider_history\.diverged/.test(raw)) {
      pushViolation(i, "daemon.provider_history_diverged", raw.trim());
    } else if (CANCEL_AGENT_RUN_TIMEOUT_RE.test(raw)) {
      pushViolation(i, "daemon.cancel_agent_run_timeout", raw.trim());
    } else if (/ws_slow_request/.test(raw) && !allowSlowRequests) {
      const durMatch = /"durationMs"\s*:\s*(\d+)|durationMs=(\d+)/.exec(raw);
      const durationMs = durMatch ? Number(durMatch[1] ?? durMatch[2]) : Number.NaN;
      const reqMatch = /"requestType"\s*:\s*"([^"]+)"|requestType=(\S+)/.exec(raw);
      const reqType = reqMatch?.[1] ?? reqMatch?.[2] ?? "unknown";
      const effectiveThresholdMs = thresholdsByType[reqType] ?? thresholdMs;
      if (Number.isFinite(durationMs) && durationMs > effectiveThresholdMs) {
        pushViolation(
          i,
          "daemon.ws_slow_request",
          `ws_slow_request durationMs=${durationMs} (> ${effectiveThresholdMs}ms) requestType=${reqType}`,
        );
      }
    }
  }

  return violations;
}

async function listDaemonLogPaths(paseoHome: string): Promise<string[]> {
  try {
    const entries = await readdir(paseoHome);
    const matches = entries.filter(isRotatedDaemonLogName);
    // Audit rotated files first (sorted), then the active `daemon.log` last.
    matches.sort((a, b) => {
      if (a === "daemon.log") return 1;
      if (b === "daemon.log") return -1;
      return a.localeCompare(b);
    });
    return matches.map((name) => join(paseoHome, name));
  } catch {
    return [];
  }
}

/**
 * Audits `<paseoHome>/daemon.log` (plus any rotated `daemon.log.*` files) and optional `daemon.out`,
 * deduplicating identical violations teed by Paseo's supervisor to both files.
 */
export async function auditDaemonLogFiles(
  paths: { paseoHome: string; daemonOutPath?: string },
  options: DaemonLogGateOptions = {},
): Promise<LogViolation[]> {
  const daemonLogViolations: LogViolation[] = [];
  const daemonLogFingerprintCounts = new Map<string, number>();

  const logFiles = await listDaemonLogPaths(paths.paseoHome);
  for (const filePath of logFiles) {
    const text = await readFile(filePath, "utf8").catch(() => "");
    if (!text) continue;
    const found = auditDaemonLogText(text, "daemon.log", options, basename(filePath));
    for (const violation of found) {
      daemonLogViolations.push(violation);
      daemonLogFingerprintCounts.set(
        violation.fingerprint,
        (daemonLogFingerprintCounts.get(violation.fingerprint) ?? 0) + 1,
      );
    }
  }

  const outViolations: LogViolation[] = [];
  if (paths.daemonOutPath) {
    const outText = await readFile(paths.daemonOutPath, "utf8").catch(() => "");
    if (outText) {
      const found = auditDaemonLogText(outText, "daemon.out", options, basename(paths.daemonOutPath));
      // Multiset deduplication: drop only as many copies from daemon.out as were already captured in daemon.log.
      const remaining = new Map(daemonLogFingerprintCounts);
      for (const violation of found) {
        const seen = remaining.get(violation.fingerprint) ?? 0;
        if (seen > 0) {
          remaining.set(violation.fingerprint, seen - 1);
          continue;
        }
        outViolations.push(violation);
      }
    }
  }

  return [...daemonLogViolations, ...outViolations];
}

/**
 * Collects and summarizes `ws_slow_request` records from `<paseoHome>/daemon.log` (and rotated files),
 * falling back to `daemonOutPath` if no `daemon.log` exists.
 */
export async function summarizeDaemonLogSlowRequests(
  paths: { paseoHome: string; daemonOutPath?: string },
  thresholdMs: number = DEFAULT_WS_SLOW_REQUEST_THRESHOLD_MS,
): Promise<SlowRequestSummary> {
  const records: SlowRequestRecord[] = [];
  const logFiles = await listDaemonLogPaths(paths.paseoHome);
  if (logFiles.length > 0) {
    for (const filePath of logFiles) {
      const text = await readFile(filePath, "utf8").catch(() => "");
      if (text) records.push(...extractSlowRequests(text, "daemon.log", basename(filePath)));
    }
  } else if (paths.daemonOutPath) {
    const text = await readFile(paths.daemonOutPath, "utf8").catch(() => "");
    if (text) records.push(...extractSlowRequests(text, "daemon.out", basename(paths.daemonOutPath)));
  }
  return summarizeSlowRequests(records, thresholdMs);
}

export function auditPluginLogs(
  entries: readonly PluginLogEntryLike[],
  options: PluginLogGateOptions = {},
): LogViolation[] {
  const requireReady = options.requireReady ?? true;
  const allowlist = options.allowlist;
  const radius = options.contextRadius ?? DEFAULT_CONTEXT_RADIUS;

  const formattedLines = entries.map((entry) => {
    const ts = entry.timestamp ? `${entry.timestamp} ` : "";
    return `${ts}[${entry.stream}] ${entry.message}`;
  });
  const violations: LogViolation[] = [];

  if (requireReady && !entries.some((entry) => entry.message.includes("Plugin ready"))) {
    const tailStart = Math.max(0, formattedLines.length - Math.max(1, radius * 2 + 1));
    const tailContext: LogContextLine[] = formattedLines.slice(tailStart).map((text, idx) => ({
      lineNumber: tailStart + idx + 1,
      text,
      isMatch: false,
    }));
    violations.push({
      source: "plugin.logs",
      origin: DEFAULT_PLUGIN_ID,
      rule: "plugin.missing_ready",
      lineNumber: 0,
      detail: 'Plugin logs do not contain "Plugin ready"',
      fingerprint: "plugin.missing_ready",
      context: tailContext,
    });
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const formatted = formattedLines[i]!;
    const rule = entry.stream === "stderr" ? "plugin.stderr" : "plugin.error_log";
    const parsed = tryParseJsonObject(entry.message);
    const context: LogAllowlistContext = {
      source: "plugin.logs",
      origin: DEFAULT_PLUGIN_ID,
      rule,
      lineNumber: entry.sequence ?? i + 1,
      raw: entry.message,
      detail: formatted,
      parsed,
      timestampMs: parseLogTimestampMs(entry.timestamp ?? parsed?.time),
    };
    if (isAllowlisted(allowlist, context, entry.message, formatted)) continue;

    if (entry.stream === "stderr") {
      violations.push({
        source: "plugin.logs",
        origin: DEFAULT_PLUGIN_ID,
        rule: "plugin.stderr",
        lineNumber: entry.sequence ?? i + 1,
        detail: entry.message,
        fingerprint: `plugin.stderr|${entry.message.trim()}`,
        context: sliceLineContext(formattedLines, i, radius),
      });
      continue;
    }

    if (isPluginMessageErrorLevel(entry.message, options.extraErrorPatterns)) {
      violations.push({
        source: "plugin.logs",
        origin: DEFAULT_PLUGIN_ID,
        rule: "plugin.error_log",
        lineNumber: entry.sequence ?? i + 1,
        detail: entry.message,
        fingerprint: `plugin.error_log|${entry.message.trim()}`,
        context: sliceLineContext(formattedLines, i, radius),
      });
    }
  }

  return violations;
}

export function createBrowserLogCollector(options: BrowserLogCollectorOptions = {}): BrowserLogCollector {
  const allowErrorList = options.allowErrorList;
  const allowWarningList = options.allowWarningList;
  const warnDenyRules = options.warnDenyPatterns ?? [
    ...DEFAULT_BROWSER_WARN_DENY_PATTERNS,
    ...(options.extraWarnDenyPatterns ?? []),
  ];
  const radius = options.contextRadius ?? DEFAULT_CONTEXT_RADIUS;

  const entries: BrowserLogEntry[] = [];
  let pageCount = 0;

  const formatEntry = (entry: BrowserLogEntry): string => {
    const tag = entry.kind === "pageerror" ? "pageerror" : `console.${entry.consoleType ?? "log"}`;
    const loc = entry.location ? ` (${entry.location})` : "";
    return `[${entry.pageLabel}] [${tag}]${loc} ${entry.text}`;
  };

  return {
    attachPage(page: PageLike, label?: string): void {
      pageCount += 1;
      const pageLabel = label ?? `page-${pageCount}`;

      page.on("pageerror", (error: Error) => {
        entries.push({
          index: entries.length + 1,
          pageLabel,
          kind: "pageerror",
          text: error.message || String(error),
        });
      });

      page.on("console", (message: ConsoleMessageLike) => {
        const consoleType = message.type();
        const loc = message.location?.();
        const location =
          loc?.url && loc.url.length > 0
            ? `${loc.url}${typeof loc.lineNumber === "number" ? `:${loc.lineNumber}` : ""}`
            : undefined;
        entries.push({
          index: entries.length + 1,
          pageLabel,
          kind: "console",
          consoleType,
          text: message.text(),
          ...(location ? { location } : {}),
        });
      });
    },

    getEntries(): readonly BrowserLogEntry[] {
      return entries;
    },

    getViolations(): LogViolation[] {
      const formattedLines = entries.map(formatEntry);
      const violations: LogViolation[] = [];

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const formatted = formattedLines[i]!;

        if (entry.kind === "pageerror") {
          const context: LogAllowlistContext = {
            source: "browser.pageerror",
            origin: entry.pageLabel,
            rule: "browser.pageerror",
            lineNumber: entry.index,
            raw: entry.text,
            detail: formatted,
            parsed: null,
            timestampMs: null,
          };
          if (isAllowlisted(allowErrorList, context, entry.text, formatted)) continue;
          violations.push({
            source: "browser.pageerror",
            origin: entry.pageLabel,
            rule: "browser.pageerror",
            lineNumber: entry.index,
            detail: entry.text,
            fingerprint: `browser.pageerror|${entry.pageLabel}|${entry.text.trim()}`,
            context: sliceLineContext(formattedLines, i, radius),
          });
          continue;
        }

        // Playwright reports console.error as `"error"` and console.warn as `"warning"`.
        if (entry.consoleType === "error") {
          const context: LogAllowlistContext = {
            source: "browser.console.error",
            origin: entry.pageLabel,
            rule: "browser.console_error",
            lineNumber: entry.index,
            raw: entry.text,
            detail: formatted,
            parsed: null,
            timestampMs: null,
          };
          if (isAllowlisted(allowErrorList, context, entry.text, formatted)) continue;
          violations.push({
            source: "browser.console.error",
            origin: entry.pageLabel,
            rule: "browser.console_error",
            lineNumber: entry.index,
            detail: entry.text,
            fingerprint: `browser.console_error|${entry.pageLabel}|${entry.text.trim()}`,
            context: sliceLineContext(formattedLines, i, radius),
          });
          continue;
        }

        if (entry.consoleType === "warning") {
          const matchedRule = warnDenyRules.find((rule) => testRegex(rule.pattern, entry.text));
          if (matchedRule) {
            const rule = `browser.console_warning.${matchedRule.id}`;
            const context: LogAllowlistContext = {
              source: "browser.console.warning",
              origin: entry.pageLabel,
              rule,
              lineNumber: entry.index,
              raw: entry.text,
              detail: formatted,
              parsed: null,
              timestampMs: null,
            };
            if (isAllowlisted(allowWarningList, context, entry.text, formatted)) continue;
            violations.push({
              source: "browser.console.warning",
              origin: entry.pageLabel,
              rule,
              lineNumber: entry.index,
              detail: entry.text,
              fingerprint: `${rule}|${entry.pageLabel}|${entry.text.trim()}`,
              context: sliceLineContext(formattedLines, i, radius),
            });
          }
        }
      }

      return violations;
    },

    assertClean(): void {
      const violations = this.getViolations();
      if (violations.length > 0) {
        throw new Error(formatLogViolations(violations));
      }
    },
  };
}

export function formatLogViolations(violations: readonly LogViolation[]): string {
  if (violations.length === 0) return "No log gate violations.";
  const header = `E2E log gate failed with ${violations.length} violation${violations.length === 1 ? "" : "s"}:`;
  const blocks = violations.map((v, idx) => {
    const loc = v.origin ? `${v.origin}:${v.lineNumber}` : `${v.source}:${v.lineNumber}`;
    const title = `[${idx + 1}] ${v.source} (${loc}) [${v.rule}] ${v.detail}`;
    if (v.context.length === 0) return title;
    const width = Math.max(...v.context.map((c) => String(c.lineNumber).length));
    const lines = v.context.map((c) => {
      const marker = c.isMatch ? ">>>" : "   ";
      const num = String(c.lineNumber).padStart(width, " ");
      return `  ${marker} ${num} | ${c.text}`;
    });
    return `${title}\n${lines.join("\n")}`;
  });
  return `${header}\n\n${blocks.join("\n\n")}`;
}

export async function assertDaemonLogClean(
  paths: { paseoHome: string; daemonOutPath?: string },
  options: DaemonLogGateOptions = {},
): Promise<void> {
  const violations = await auditDaemonLogFiles(paths, options);
  if (violations.length > 0) {
    throw new Error(formatLogViolations(violations));
  }
}

export function assertPluginLogsClean(
  entries: readonly PluginLogEntryLike[],
  options: PluginLogGateOptions = {},
): void {
  const violations = auditPluginLogs(entries, options);
  if (violations.length > 0) {
    throw new Error(formatLogViolations(violations));
  }
}
