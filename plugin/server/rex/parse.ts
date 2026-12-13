import { fileURLToPath } from "node:url";
import type { AgentInfo, AgentSessionInfo, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { isValidRexHost } from "./ids.js";
import type { RexProgramStatus } from "./parse-inspect.js";

export interface RawRexSession {
  host: string | null;
  id: string;
  label: string;
}

export interface RawRexWindow {
  host: string | null;
  id: string;
  sessionId: string;
  label: string;
  index: number;
  active: boolean;
}

export interface RawRexBlock {
  host: string | null;
  id: string;
  sessionId: string;
  windowId: string;
  label: string;
  index: number;
  focused: boolean;
}

/** Per-block raw inspection state retained in `HostSnapshot` so push events can patch incrementally without CLI polls. */
export interface RexBlockInspectState {
  block: RawRexBlock;
  pwd: string | null;
  titleRaw: string | null;
  /** Raw OSC 7501 `program_status` records keyed by record id (`""` = root record). */
  progStatusRecords: Map<string, Record<string, unknown>>;
  progStatus: RexProgramStatus | null;
  proc: PaneProcessInfo;
  agentKind: string | null;
  agentSession: AgentSessionInfo | null;
  /** Last seen `process_changed` generation (used to ignore out-of-order process events). */
  processGeneration: number | null;
  /** True when `proc` or `progStatus` was preserved from a prior read after a transient probe failure. */
  stale?: boolean;
  /** Timestamp (ms) of the last fresh `process` + `program_status` inspection for this block. */
  lastFreshAt?: number;
  /** Consecutive probe failures while preserving prior known block state. */
  consecutiveFailures?: number;
}

export interface HostSnapshot {
  host: string | null;
  sessions: RawRexSession[];
  windows: RawRexWindow[];
  blocks: RawRexBlock[];
  panes: PaneInfo[];
  agents: AgentInfo[];
  processByPaneId: Map<string, PaneProcessInfo>;
  blockStateByPaneId: Map<string, RexBlockInspectState>;
  fetchedAt: number;
  /** Timestamp (ms) of the last real successful host fetch (not reset by failure-backoff re-stamping). */
  lastFreshAt?: number;
  /** True when this snapshot is preserved from a prior fetch after a remote refresh failure. */
  stale?: boolean;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export interface RexFormatPayload {
  content: string;
  /** Set only when more output remains (`blob_read` id). */
  id: number | null;
  /** Total byte length of the full formatted output, when reported by the server. */
  total: number | null;
  /** True when `content` is the entire output, when reported by the server. */
  eof: boolean | null;
}

/** Parse `com.superlogical.terminal.format` JSON output. Returns `null` when `content` is absent. */
export function parseRexFormatPayload(raw: unknown): RexFormatPayload | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const content = asString(obj.content);
  if (content === undefined) return null;
  const rawId = asNumber(obj.id);
  const id = rawId !== undefined && Number.isInteger(rawId) && rawId >= 0 ? rawId : null;
  const rawTotal = asNumber(obj.total);
  const total = rawTotal !== undefined && Number.isInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null;
  const eof = typeof obj.eof === "boolean" ? obj.eof : null;
  return { content, id, total, eof };
}

export interface RexBlobReadPayload {
  id: number;
  data: string;
  total: number;
  eof: boolean;
}

/** Parse `com.superlogical.terminal.blob_read` JSON output. Returns `null` when required fields are missing. */
export function parseRexBlobReadPayload(raw: unknown): RexBlobReadPayload | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asNumber(obj.id);
  const data = asString(obj.data);
  const total = asNumber(obj.total);
  if (
    id === undefined ||
    !Number.isInteger(id) ||
    id < 0 ||
    data === undefined ||
    total === undefined ||
    !Number.isInteger(total) ||
    total < 0 ||
    typeof obj.eof !== "boolean"
  ) {
    return null;
  }
  return { id, data, total, eof: obj.eof };
}

export interface RexTerminalSize {
  columns: number;
  rows: number;
}

/** Parse `com.superlogical.terminal.size` JSON output. Returns `null` when `rows`/`columns` are missing or invalid. */
export function parseRexSizePayload(raw: unknown): RexTerminalSize | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const columns = asNumber(obj.columns);
  const rows = asNumber(obj.rows);
  if (
    columns === undefined ||
    !Number.isInteger(columns) ||
    columns <= 0 ||
    rows === undefined ||
    !Number.isInteger(rows) ||
    rows <= 0
  ) {
    return null;
  }
  return { columns, rows };
}

export interface RexTerminalModes {
  /** Active screen buffer: `'primary'` or `'alternate'` (any unknown value is normalized to `'primary'` per schema). */
  screen: "primary" | "alternate";
  /** DEC private mode 2004 (`bracketed_paste`), or `null` when not reported in `modes`. */
  bracketedPaste: boolean | null;
}

/** Parse `com.superlogical.terminal.modes` JSON output. Returns `null` when the payload is absent or unrecognized. */
export function parseRexModesPayload(raw: unknown): RexTerminalModes | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const rawScreen = asString(obj.screen);
  if (rawScreen === undefined) return null;
  const screen: "primary" | "alternate" = rawScreen === "alternate" ? "alternate" : "primary";
  let bracketedPaste: boolean | null = null;
  if (Array.isArray(obj.modes)) {
    for (const item of obj.modes) {
      const rec = asRecord(item);
      if (!rec || rec.ansi === true || typeof rec.set !== "boolean") continue;
      if (rec.name === "bracketed_paste" || rec.number === 2004) {
        bracketedPaste = rec.set;
        break;
      }
    }
  }
  return { screen, bracketedPaste };
}

export interface RexInputMode {
  echo: boolean;
  canonical: boolean | null;
  signals: boolean | null;
}

/** Parse `com.superlogical.terminal.input_mode` JSON output. Returns `null` when `echo` is absent (e.g. Windows/older server). */
export function parseRexInputModePayload(raw: unknown): RexInputMode | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj.echo !== "boolean") return null;
  return {
    echo: obj.echo,
    canonical: typeof obj.canonical === "boolean" ? obj.canonical : null,
    signals: typeof obj.signals === "boolean" ? obj.signals : null,
  };
}

/**
 * True when Rex reports a hidden password-input prompt (`echo: false` with canonical line input enabled).
 * Raw-mode TUIs (Claude Code, Codex, Pi, vim) disable both `canonical` and `echo` (`canonical: false, echo: false`)
 * so they can render their own input box; refusing only when `canonical !== false` blocks `sudo`/`ssh`/`passwd`
 * password prompts without breaking interactive TUI agents.
 */
export function isRexPasswordInputMode(mode: RexInputMode | null | undefined): boolean {
  return Boolean(mode && mode.echo === false && mode.canonical !== false);
}

/** Human-readable write refusal reason when a Rex block cannot safely accept automated writes, else `null`. */
export function rexPaneWriteBlockReason(paneId: string, inputMode: RexInputMode | null | undefined): string | null {
  if (isRexPasswordInputMode(inputMode)) {
    return `Rex pane ${paneId} is waiting for hidden password input (echo disabled) and cannot accept automated writes`;
  }
  return null;
}

/**
 * Derive a persisted agent name from a Rex block's native label (`session.set_block_label`).
 * Filters out Rex's built-in default labels (`""`, `"shell"`, and `"Block <hex-prefix>"` restored by an empty label).
 */
export function rexBlockLabelName(label: string | null | undefined, blockId?: string): string | null {
  const trimmed = label?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "shell") return null;
  if (/^Block\s+[0-9a-f]{6,}$/i.test(trimmed)) return null;
  if (blockId) {
    const rawId = blockId.startsWith("block:") ? blockId.slice("block:".length) : blockId;
    if (rawId && (trimmed === `Block ${rawId}` || trimmed === `Block ${rawId.slice(0, 8)}`)) {
      return null;
    }
  }
  return trimmed;
}

/** Slice to the trailing `maxLines` lines while preserving whether `text` ended with a newline (avoiding off-by-one). */
export function sliceTailLines(text: string, maxLines: number): string {
  if (maxLines <= 0) return "";
  const hasTrailingNewline = text.endsWith("\n");
  const body = hasTrailingNewline ? text.slice(0, -1) : text;
  const lines = body.split("\n");
  if (lines.length <= maxLines) return text;
  const sliced = lines.slice(-maxLines).join("\n");
  return hasTrailingNewline ? `${sliced}\n` : sliced;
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

export function emptyHostSnapshot(host: string | null): HostSnapshot {
  return {
    host,
    sessions: [],
    windows: [],
    blocks: [],
    panes: [],
    agents: [],
    processByPaneId: new Map(),
    blockStateByPaneId: new Map(),
    fetchedAt: 0,
    lastFreshAt: 0,
  };
}
