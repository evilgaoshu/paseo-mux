// Failure diagnostics for backend restart E2E tests (7c in daemon-e2e-lifecycle.integration.ts, #565).
// Strictly Node-only (no playwright/DOM imports) and privacy-safe: extracts `session_frozen` reasons
// and restart-window plugin log lines while stripping/redacting any prompt text.
import { parseLogTimestampMs, type PluginLogEntryLike } from "./e2e-log-gate.js";

const DEFAULT_WINDOW_BEFORE_MS = 2_000;
const DEFAULT_MAX_LOG_LINES = 80;
const DEFAULT_MAX_LINE_CHARS = 400;
const DEFAULT_RPC_TIMEOUT_MS = 4_000;

const SENSITIVE_KEY_PATTERN =
  "prompt|text|body|content|message|input|description|excerpt|command|cmdline|argv|screen|snapshot|output|transcript|tool_?input|token|secret|password|raw";

const LOGFMT_SENSITIVE_RE = new RegExp(
  `\\b((?:${SENSITIVE_KEY_PATTERN})[A-Za-z0-9_.-]*)\\s*=\\s*(?:"(?:\\\\.|[^"\\\\])*"|'[^']*'|\\S+)`,
  "gi",
);

const JSON_SENSITIVE_RE = new RegExp(
  `("(?:${SENSITIVE_KEY_PATTERN})[A-Za-z0-9_.-]*"\\s*:\\s*)(?:"(?:\\\\.|[^"\\\\])*"|\\[[^\\]]*\\]|\\{[^}]*\\})`,
  "gi",
);

export interface SessionFrozenRecord {
  readonly timestamp: string | null;
  readonly reason: string;
  readonly paneId: string | null;
  readonly terminalId: string | null;
  readonly adapter: string | null;
  readonly fields: Readonly<Record<string, string>>;
}

export interface RestartDiagnosticClient {
  getPluginLogs(pluginId: string): Promise<unknown>;
  fetchAgent(agentId: string): Promise<unknown>;
}

export interface FormatRestartDiagnosticsParams {
  readonly backend: string;
  readonly paneId: string;
  readonly agentId: string;
  readonly restartStartedMs: number;
  readonly logs: readonly PluginLogEntryLike[];
  readonly redactTexts?: readonly string[];
  readonly agentOutcome?: string | null;
  readonly agentNoticeTitles?: readonly string[];
  readonly windowBeforeMs?: number;
  readonly maxLines?: number;
}

export interface CollectRestartDiagnosticsParams {
  readonly backend: string;
  readonly paneId: string;
  readonly agentId: string;
  readonly restartStartedMs: number;
  readonly pluginId: string;
  readonly client: RestartDiagnosticClient;
  readonly redactTexts?: readonly string[];
  readonly windowBeforeMs?: number;
  readonly maxLines?: number;
  readonly timeoutMs?: number;
}

function stripAnsiAndControls(raw: string): string {
  const noAnsi = raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
  let out = "";
  for (let i = 0; i < noAnsi.length; i++) {
    const code = noAnsi.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      out += noAnsi[i]!;
    }
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redact explicit prompt literals and sensitive key/value fields so failure diagnostics never leak prompt text.
 */
export function sanitizePluginLogLine(line: string, redactTexts: readonly string[] = []): string {
  let clean = stripAnsiAndControls(line).trim();
  clean = clean.replace(JSON_SENSITIVE_RE, '$1"[redacted]"');
  clean = clean.replace(LOGFMT_SENSITIVE_RE, "$1=[redacted]");
  const needles = [...new Set(redactTexts.map((t) => t.trim()).filter((t) => t.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  for (const needle of needles) {
    clean = clean.replace(new RegExp(escapeRegExp(needle), "gi"), "[redacted-prompt]");
  }
  if (clean.length > DEFAULT_MAX_LINE_CHARS) {
    clean = `${clean.slice(0, DEFAULT_MAX_LINE_CHARS - 1)}…`;
  }
  return clean;
}

function parseLogfmtFields(message: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const tokenRe = /\b([A-Za-z0-9_.-]+)=("(?:\\.|[^"\\])*"|\S+)/g;
  for (const match of message.matchAll(tokenRe)) {
    const key = match[1];
    let val = match[2];
    if (!key || val === undefined) continue;
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    fields[key] = val;
  }
  return fields;
}

/**
 * Extract structured `session_frozen` records emitted by `MuxHarnessSession.freeze()` (`server/session.ts`).
 */
export function extractSessionFrozenEntries(
  entries: readonly PluginLogEntryLike[],
  options: { paneId?: string } = {},
): SessionFrozenRecord[] {
  const records: SessionFrozenRecord[] = [];
  for (const entry of entries) {
    if (!entry.message.includes("event=session_frozen")) continue;
    const fields = parseLogfmtFields(entry.message);
    if (fields.event !== "session_frozen") continue;
    const paneId = fields.paneId ?? null;
    const terminalId = fields.terminalId ?? null;
    if (options.paneId && paneId !== options.paneId && terminalId !== options.paneId) {
      continue;
    }
    records.push({
      timestamp: entry.timestamp ?? null,
      reason: fields.reason ?? "unknown",
      paneId,
      terminalId,
      adapter: fields.adapter ?? null,
      fields,
    });
  }
  return records;
}

function normalizePluginLogs(raw: unknown): PluginLogEntryLike[] {
  if (!Array.isArray(raw)) return [];
  const out: PluginLogEntryLike[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { sequence?: unknown; timestamp?: unknown; stream?: unknown; message?: unknown };
    if (typeof rec.message !== "string") continue;
    out.push({
      ...(typeof rec.sequence === "number" ? { sequence: rec.sequence } : {}),
      ...(typeof rec.timestamp === "string" ? { timestamp: rec.timestamp } : {}),
      stream: typeof rec.stream === "string" ? rec.stream : "stdout",
      message: rec.message,
    });
  }
  return out;
}

function formatFrozenRecord(record: SessionFrozenRecord): string {
  const orderedKeys = [
    "reason",
    "paneId",
    "terminalId",
    "adapter",
    "prevPid",
    "nextPid",
    "ttyChanged",
    "instanceChanged",
    "refChanged",
    "hasRef",
  ] as const;
  const parts: string[] = [];
  for (const key of orderedKeys) {
    const val = key === "reason" ? record.reason : record.fields[key];
    if (val !== undefined) parts.push(`${key}=${val}`);
  }
  const tsPrefix = record.timestamp ? `${record.timestamp} ` : "";
  return `${tsPrefix}${parts.join(" ")}`;
}

/**
 * Format privacy-safe diagnostics for a 7c backend-restart failure:
 * - Extracted `session_frozen` reason(s) and freeze metadata
 * - Bound agent outcome and static notice titles (never descriptions or prompt text)
 * - Sanitized plugin log lines around `restartStartedMs`
 */
export function formatRestartFailureDiagnostics(params: FormatRestartDiagnosticsParams): string {
  const windowBeforeMs = params.windowBeforeMs ?? DEFAULT_WINDOW_BEFORE_MS;
  const maxLines = Math.max(1, params.maxLines ?? DEFAULT_MAX_LOG_LINES);
  const redactTexts = params.redactTexts ?? [];
  const windowStartMs = params.restartStartedMs - windowBeforeMs;

  const targetFrozen = extractSessionFrozenEntries(params.logs, { paneId: params.paneId });
  const allFrozen = targetFrozen.length > 0 ? targetFrozen : extractSessionFrozenEntries(params.logs);

  const hasTimestamps = params.logs.some((entry) => parseLogTimestampMs(entry.timestamp) !== null);
  const windowEntries: PluginLogEntryLike[] = [];
  for (const entry of params.logs) {
    const ts = parseLogTimestampMs(entry.timestamp);
    const isTargetFreeze =
      entry.message.includes("event=session_frozen") &&
      (entry.message.includes(params.paneId) || allFrozen.length > 0);
    if (hasTimestamps) {
      if ((ts !== null && ts >= windowStartMs) || isTargetFreeze) {
        windowEntries.push(entry);
      }
    } else {
      windowEntries.push(entry);
    }
  }
  const sliced = windowEntries.slice(-maxLines);

  const sections: string[] = [];
  sections.push(
    `--- 7c restart diagnostics (backend=${params.backend} paneId=${params.paneId} agentId=${params.agentId} outcome=${params.agentOutcome ?? "unknown"}) ---`,
  );

  if (allFrozen.length > 0) {
    const scopeNote = targetFrozen.length > 0 ? "" : " (unmatched paneId; showing all session_frozen entries)";
    sections.push(
      `session_frozen${scopeNote}:\n${allFrozen.map((rec) => `  ${formatFrozenRecord(rec)}`).join("\n")}`,
    );
  } else {
    sections.push("session_frozen: (none found in plugin logs)");
  }

  if (params.agentNoticeTitles && params.agentNoticeTitles.length > 0) {
    const cleanTitles = params.agentNoticeTitles.map((t) => sanitizePluginLogLine(t, redactTexts)).filter(Boolean);
    if (cleanTitles.length > 0) {
      sections.push(`agent notices (titles only): ${cleanTitles.join(" | ")}`);
    }
  }

  if (sliced.length > 0) {
    const formattedLogs = sliced.map((entry) => {
      const ts = entry.timestamp ? `${entry.timestamp} ` : "";
      const cleanMsg = sanitizePluginLogLine(entry.message, redactTexts);
      return `  ${ts}[${entry.stream}] ${cleanMsg}`;
    });
    sections.push(
      `plugin logs around restart (${sliced.length}/${windowEntries.length} in window since ${new Date(windowStartMs).toISOString()}):\n${formattedLogs.join("\n")}`,
    );
  } else {
    sections.push(
      `plugin logs around restart: (0 entries in window since ${new Date(windowStartMs).toISOString()}; total plugin logs=${params.logs.length})`,
    );
  }

  sections.push("--- end 7c restart diagnostics ---");
  return sections.join("\n");
}

async function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Best-effort async collector for 7c failure diagnostics. Never throws.
 */
export async function collectRestartFailureDiagnostics(params: CollectRestartDiagnosticsParams): Promise<string> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  let logs: PluginLogEntryLike[] = [];
  let logsError: string | null = null;
  let agentOutcome: string | null = null;
  let agentNoticeTitles: string[] = [];

  try {
    const rawLogs = await withBoundedTimeout(params.client.getPluginLogs(params.pluginId), timeoutMs);
    logs = normalizePluginLogs(rawLogs);
  } catch (error) {
    logsError = error instanceof Error ? error.message : String(error);
  }

  try {
    const snapshot = (await withBoundedTimeout(params.client.fetchAgent(params.agentId), timeoutMs)) as {
      agent?: { metadata?: { mux?: { outcome?: string } }; notices?: Array<{ title?: string }> };
      metadata?: { mux?: { outcome?: string } };
      notices?: Array<{ title?: string }>;
    } | null;
    agentOutcome = snapshot?.agent?.metadata?.mux?.outcome ?? snapshot?.metadata?.mux?.outcome ?? null;
    const notices = snapshot?.agent?.notices ?? snapshot?.notices ?? [];
    agentNoticeTitles = notices
      .map((n) => (typeof n?.title === "string" ? n.title : ""))
      .filter((t) => t.length > 0);
  } catch {
    // Best-effort only.
  }

  const formatted = formatRestartFailureDiagnostics({
    backend: params.backend,
    paneId: params.paneId,
    agentId: params.agentId,
    restartStartedMs: params.restartStartedMs,
    logs,
    redactTexts: params.redactTexts,
    agentOutcome,
    agentNoticeTitles,
    windowBeforeMs: params.windowBeforeMs,
    maxLines: params.maxLines,
  });
  return logsError ? `${formatted}\n[note: getPluginLogs failed: ${sanitizePluginLogLine(logsError, params.redactTexts)}]` : formatted;
}
