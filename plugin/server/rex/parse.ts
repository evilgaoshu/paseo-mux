import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentInfo, AgentSessionInfo, AgentStatus, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { canonicalTtyDevicePath } from "../backend/ps-table-cache.js";
import { isValidRexBlockId, isValidRexHost, isValidRexSessionId, isValidRexWindowId } from "./ids.js";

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

export interface RexProgramStatus {
  app?: string | null;
  state?: string | null;
  kind?: string | null;
  title?: string | null;
  msg?: string | null;
  progress?: number | null;
  ownerPid?: number | null;
  ownerName?: string | null;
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

export type RexBlockRefreshScope =
  | "process"
  | "program_status"
  | "title"
  | "pwd"
  | "program_resume"
  | "all";

export interface RexBlockRefreshRequest {
  blockId: string;
  sessionId: string | null;
  scopes: Set<RexBlockRefreshScope>;
  /** Set for `block_created` when the parent session and window are already known. */
  created?: {
    windowId: string;
    label: string;
    focused: boolean;
  };
}

export type ParsedRexEvent =
  | { kind: "ignore" }
  | { kind: "resync"; reason: string }
  | { kind: "full_reconcile"; reason: string; sessionId?: string | null }
  | {
      kind: "block_process_changed";
      sessionId: string | null;
      blockId: string;
      generation: number | null;
      payload: Record<string, unknown>;
    }
  | {
      kind: "block_program_status_changed";
      sessionId: string | null;
      blockId: string;
      records?: unknown[];
      record?: Record<string, unknown> | null;
      cleared?: boolean;
    }
  | {
      kind: "block_title_changed";
      sessionId: string | null;
      blockId: string;
      title: string | null;
    }
  | {
      kind: "block_pwd_changed";
      sessionId: string | null;
      blockId: string;
      pwd: string | null;
    }
  | {
      kind: "block_child_exited";
      sessionId: string | null;
      blockId: string;
      exitCode: number | null;
    }
  | {
      kind: "block_label_changed";
      sessionId: string | null;
      blockId: string;
      label: string;
    }
  | {
      kind: "block_closed";
      sessionId: string | null;
      blockId: string;
    }
  | {
      kind: "block_created";
      sessionId: string | null;
      windowId: string | null;
      blockId: string;
      label: string;
      focused: boolean;
    }
  | {
      kind: "block_refresh";
      sessionId: string | null;
      blockId: string;
      reason: string;
      scope: RexBlockRefreshScope;
    };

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

export function parseProgramStatusPayload(raw: unknown): RexProgramStatus | null {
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

export function extractProgramStatusRecordsMap(raw: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        const rec = asRecord(item);
        if (rec && asString(rec.state)) {
          out.set(asString(rec.id) ?? "", rec);
        }
      }
      return;
    }
    const obj = asRecord(node);
    if (!obj) return;
    if (asString(obj.state)) {
      out.set(asString(obj.id) ?? "", obj);
      return;
    }
    if (obj.root) visit(obj.root);
    if (obj.status) visit(obj.status);
    if (obj.records) visit(obj.records);
    if (obj.record) visit(obj.record);
  };
  visit(raw);
  return out;
}

function extractProgramStatusRecord(obj: Record<string, unknown>): RexProgramStatus {
  const owner = asRecord(obj.owner);
  return {
    app: asString(obj.app) ?? asString(obj.effective_app) ?? null,
    state: asString(obj.state) ?? null,
    kind: asString(obj.kind) ?? null,
    title: asString(obj.title) ?? null,
    msg: asString(obj.msg) ?? asString(obj.message) ?? null,
    progress: asNumber(obj.progress) ?? null,
    ownerPid: asNumber(owner?.pid) ?? null,
    ownerName: asString(owner?.name) ?? null,
  };
}

export interface RexResumeRecord {
  argv: string[];
  program: string | null;
  chosen: boolean;
  trusted: boolean | null;
  ownerPid: number | null;
  ownerName: string | null;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string");
}

function trustedRank(trusted: boolean | null): number {
  if (trusted === true) return 2;
  if (trusted === null) return 1;
  return 0;
}

export function extractResumeRecords(raw: unknown): RexResumeRecord[] {
  const out: RexResumeRecord[] = [];
  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      if (isNonEmptyStringArray(node)) {
        out.push({ argv: node, program: null, chosen: false, trusted: null, ownerPid: null, ownerName: null });
      } else {
        for (const item of node) visit(item);
      }
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    const argv = isNonEmptyStringArray(rec.command)
      ? rec.command
      : isNonEmptyStringArray(rec.argv)
        ? rec.argv
        : null;
    if (argv) {
      const owner = asRecord(rec.owner);
      const rawOwnerPid = asNumber(owner?.pid);
      out.push({
        argv,
        program: asString(rec.program)?.trim() || null,
        chosen: rec.chosen === true,
        trusted: typeof rec.trusted === "boolean" ? rec.trusted : null,
        ownerPid: rawOwnerPid !== undefined && Number.isSafeInteger(rawOwnerPid) && rawOwnerPid > 0 ? rawOwnerPid : null,
        ownerName: asString(owner?.name)?.trim() || null,
      });
    }
    if (rec.record) visit(rec.record);
    if (rec.records) visit(rec.records);
    if (rec.words && typeof rec.words === "object") {
      for (const val of Object.values(rec.words as Record<string, unknown>)) visit(val);
    }
  };
  visit(raw);
  // Stable sort: prioritize Rex's `chosen: true` record, then `trusted: true` > unspecified > `trusted: false`.
  return out.sort((a, b) => {
    const chosenDiff = (b.chosen ? 1 : 0) - (a.chosen ? 1 : 0);
    if (chosenDiff !== 0) return chosenDiff;
    return trustedRank(b.trusted) - trustedRank(a.trusted);
  });
}

export function extractResumeArgvs(raw: unknown): string[][] {
  return extractResumeRecords(raw).map((r) => r.argv);
}

/**
 * On macOS Rex starts the block's shell through `/usr/bin/login`, so `child` is `login` and the shell is the process
 * directly below it. `ancestors` lists the foreground process's parents nearest first and ends with `child`
 * (`[login]` when the shell itself is in the foreground, `[shell, login]` or `[…, shell, login]` while something runs
 * under it). Returns that shell's pid, or null when `child` is not `login` or the payload has any other shape.
 */
function shellPidBelowLogin(
  childRaw: Record<string, unknown> | null,
  ancestorsRaw: unknown[],
  fgPid: number | null,
): number | null {
  if (!childRaw) return null;
  const childPath = asString(childRaw.path);
  if (asString(childRaw.name) !== "login" && (childPath === undefined || basename(childPath) !== "login")) return null;
  const childPid = asNumber(childRaw.pid);
  if (childPid === undefined || ancestorsRaw.length === 0) return null;
  if (asNumber(asRecord(ancestorsRaw[ancestorsRaw.length - 1])?.pid) !== childPid) return null;
  if (ancestorsRaw.length === 1) return fgPid !== null && fgPid !== childPid ? fgPid : null;
  return asNumber(asRecord(ancestorsRaw[ancestorsRaw.length - 2])?.pid) ?? null;
}

export function parseProcessPayload(paneId: string, raw: unknown, fallbackCwd: string | null): PaneProcessInfo {
  const obj = asRecord(raw) ?? {};
  const childRaw = asRecord(obj.child);
  const ancestorsRaw = Array.isArray(obj.ancestors) ? obj.ancestors : [];
  const lastAncestor = ancestorsRaw.length > 0 ? asRecord(ancestorsRaw[ancestorsRaw.length - 1]) : null;
  const fgRaw = asRecord(obj.foreground) ?? asRecord(obj.foreground_process);
  const fgPid = asNumber(fgRaw?.pid) ?? asNumber(obj.foreground_pid) ?? null;
  const shellPid =
    shellPidBelowLogin(childRaw, ancestorsRaw, fgPid) ??
    asNumber(childRaw?.pid) ??
    asNumber(lastAncestor?.pid) ??
    asNumber(obj.shell_pid) ??
    asNumber(obj.pid) ??
    null;
  const tty = canonicalTtyDevicePath(asString(obj.tty) ?? asString(fgRaw?.tty));

  const fgProcesses: PaneProcessInfo["foreground_processes"] = [];
  const pushProc = (p: Record<string, unknown>) => {
    const pid = asNumber(p.pid);
    if (pid === undefined) return;
    const explicitArgv = Array.isArray(p.argv) ? p.argv.map(String) : [];
    const argv0 = asString(p.argv0) ?? asString(p.invoked_path) ?? asString(p.path) ?? explicitArgv[0] ?? null;
    const name = asString(p.name) ?? asString(p.comm) ?? (argv0 ? basename(argv0) : "");
    const script = asString(p.script)?.trim() || null;
    const baseArgv = explicitArgv.length > 0 ? explicitArgv : argv0 ? [argv0] : name ? [name] : [];
    const argv = script && baseArgv.length <= 1 && baseArgv[0] !== script ? [...baseArgv, script] : baseArgv;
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

  const resolvedFgPid = fgPid ?? fgProcesses[0]?.pid ?? null;
  const foregroundUnknown = resolvedFgPid === null && fgProcesses.length === 0 && obj.last_exit == null;
  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: resolvedFgPid,
    tty,
    foreground_processes: fgProcesses,
    ...(foregroundUnknown ? { foreground_unknown: true } : {}),
  };
}

const IGNORED_SESSION_INNER_EVENTS = new Set([
  "client_connected",
  "client_disconnected",
  "block_owner_changed",
  "client_changed",
]);

const IGNORED_SERVER_EVENTS = new Set([
  "client_joined",
  "client_left",
  "client_changed",
  "heartbeat",
  "hosts_changed",
  "keymap_changed",
  "tailscale_status_changed",
]);

const RESYNC_EVENT_TYPES = new Set([
  "missed",
  "events_missed",
  "events_lost",
  "overflow",
  "resync",
  "lagged",
  "gap",
]);

const IGNORED_TERMINAL_BLOCK_EVENTS = new Set([
  "ports_changed",
  "bell",
  "clipboard_written",
  "selection_copied",
  "size_changed",
  "theme_changed",
  "modes_changed",
]);

function normalizeSessionId(raw: string | undefined): string | null {
  if (!raw) return null;
  const id = raw.startsWith("session:") ? raw : `session:${raw}`;
  return isValidRexSessionId(id) ? id : null;
}

function normalizeWindowId(raw: string | undefined): string | null {
  if (!raw) return null;
  const id = raw.startsWith("window:") ? raw : `window:${raw}`;
  return isValidRexWindowId(id) ? id : null;
}

function normalizeBlockId(raw: string | undefined): string | null {
  if (!raw) return null;
  const id = raw.startsWith("block:") ? raw : `block:${raw}`;
  return isValidRexBlockId(id) ? id : null;
}

function hasOverflowMarker(rec: Record<string, unknown>, type: string): boolean {
  if (RESYNC_EVENT_TYPES.has(type)) return true;
  if (rec.events_lost === true || rec.eventsLost === true || rec.overflow === true) return true;
  if ((asNumber(rec.missed) ?? 0) > 0 || (asNumber(rec.dropped) ?? 0) > 0) return true;
  const payload = asRecord(rec.payload);
  if (payload) {
    if (payload.events_lost === true || payload.eventsLost === true || payload.overflow === true) return true;
    if ((asNumber(payload.missed) ?? 0) > 0 || (asNumber(payload.dropped) ?? 0) > 0) return true;
  }
  return false;
}

function parseBlockEvent(eventRec: Record<string, unknown>, outerSessionId: string | null): ParsedRexEvent {
  const innerPayload = asRecord(eventRec.payload);
  // Live Rex wraps block metadata under `payload: { block_id, creator_name, name, payload }`;
  // flat test envelopes place `block_id`, `name`, `payload` directly on `eventRec`.
  const wrapped = Boolean(
    innerPayload &&
      !asString(eventRec.block_id) &&
      (asString(innerPayload.block_id) || asString(innerPayload.name) || asString(innerPayload.creator_name)),
  );
  const env = wrapped ? innerPayload! : eventRec;
  const data = wrapped ? innerPayload!.payload : eventRec.payload;

  const creator = asString(env.creator_name) ?? asString(env.creator);
  if (creator && creator !== "com.superlogical.terminal") {
    return { kind: "ignore" };
  }

  const sessionId = outerSessionId ?? normalizeSessionId(asString(env.session_id) ?? asString(eventRec.session_id));
  const blockId = normalizeBlockId(asString(env.block_id));
  if (!blockId) {
    return { kind: "full_reconcile", reason: "block_event_missing_id", sessionId };
  }

  const name = asString(env.name) ?? "";
  if (name && IGNORED_TERMINAL_BLOCK_EVENTS.has(name)) {
    return { kind: "ignore" };
  }

  if (name === "process_changed") {
    const dataRec = asRecord(data);
    if (
      dataRec &&
      ("foreground" in dataRec ||
        "foreground_process" in dataRec ||
        "child" in dataRec ||
        "foreground_processes" in dataRec)
    ) {
      return {
        kind: "block_process_changed",
        sessionId,
        blockId,
        generation: asNumber(dataRec.generation) ?? null,
        payload: dataRec,
      };
    }
    return { kind: "block_refresh", sessionId, blockId, reason: "process_changed", scope: "process" };
  }

  if (name === "program_status_changed" || name === "program_status") {
    if (Array.isArray(data)) {
      return { kind: "block_program_status_changed", sessionId, blockId, records: data };
    }
    const dataRec = asRecord(data);
    if (dataRec) {
      if (Array.isArray(dataRec.records)) {
        return { kind: "block_program_status_changed", sessionId, blockId, records: dataRec.records };
      }
      if (dataRec.records === null) {
        return { kind: "block_program_status_changed", sessionId, blockId, cleared: true };
      }
      if (dataRec.cleared === true || dataRec.removed === true || dataRec.deleted === true) {
        return { kind: "block_program_status_changed", sessionId, blockId, record: dataRec, cleared: true };
      }
      if ("record" in dataRec) {
        const rec = asRecord(dataRec.record);
        return { kind: "block_program_status_changed", sessionId, blockId, record: rec, cleared: dataRec.record === null };
      }
      if ("status" in dataRec) {
        const rec = asRecord(dataRec.status);
        return { kind: "block_program_status_changed", sessionId, blockId, record: rec, cleared: dataRec.status === null };
      }
      if ("root" in dataRec) {
        const rec = asRecord(dataRec.root);
        return { kind: "block_program_status_changed", sessionId, blockId, record: rec, cleared: dataRec.root === null };
      }
      if ("state" in dataRec) {
        const stateStr = asString(dataRec.state)?.trim() ?? "";
        return {
          kind: "block_program_status_changed",
          sessionId,
          blockId,
          record: dataRec,
          cleared: !stateStr,
        };
      }
    }
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "program_status" };
  }

  if (name === "title_changed" || name === "title") {
    if (typeof data === "string") {
      return { kind: "block_title_changed", sessionId, blockId, title: data.trim() || null };
    }
    const dataRec = asRecord(data);
    if (dataRec && "title" in dataRec) {
      return { kind: "block_title_changed", sessionId, blockId, title: asString(dataRec.title)?.trim() || null };
    }
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "title" };
  }

  if (name === "pwd_changed" || name === "pwd") {
    if (typeof data === "string") {
      return { kind: "block_pwd_changed", sessionId, blockId, pwd: parseRexFileUrl(data) };
    }
    const dataRec = asRecord(data);
    if (dataRec && ("pwd" in dataRec || "url" in dataRec || "path" in dataRec || Object.keys(dataRec).length === 0)) {
      const rawPwd = asString(dataRec.pwd) ?? asString(dataRec.url) ?? asString(dataRec.path);
      return { kind: "block_pwd_changed", sessionId, blockId, pwd: parseRexFileUrl(rawPwd) };
    }
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "pwd" };
  }

  if (name === "child_exited") {
    const dataRec = asRecord(data);
    return {
      kind: "block_child_exited",
      sessionId,
      blockId,
      exitCode: asNumber(dataRec?.exit_code) ?? null,
    };
  }

  if (name === "program_resume_changed") {
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "program_resume" };
  }

  return { kind: "block_refresh", sessionId, blockId, reason: name || "block_event", scope: "all" };
}

/**
 * Parse a Rex `events --all --json` NDJSON object into a typed incremental/refresh/reconcile action.
 * Strictly ignores client join/connect churn and non-terminal block events so CLI probes never loop.
 */
export function parseRexEvent(raw: unknown): ParsedRexEvent {
  const rec = asRecord(raw);
  if (!rec) return { kind: "ignore" };
  const type = asString(rec.type) ?? asString(rec.event) ?? "";
  if (hasOverflowMarker(rec, type)) {
    return { kind: "resync", reason: type || "missed" };
  }
  if (IGNORED_SERVER_EVENTS.has(type)) {
    return { kind: "ignore" };
  }
  if (
    type === "session_created" ||
    type === "session_destroyed" ||
    type === "session_moved" ||
    type === "session_label_changed"
  ) {
    const payload = asRecord(rec.payload);
    const sessionId = normalizeSessionId(asString(rec.session_id) ?? asString(payload?.session_id));
    return { kind: "full_reconcile", reason: type, sessionId };
  }
  if (type === "block_event") {
    return parseBlockEvent(rec, null);
  }
  if (type === "session_event") {
    const payload = asRecord(rec.payload);
    const sessionId = normalizeSessionId(asString(payload?.session_id) ?? asString(rec.session_id));
    const inner = asRecord(payload?.event);
    if (!inner) {
      return { kind: "full_reconcile", reason: "session_event", sessionId };
    }
    const innerType = asString(inner.type) ?? "";
    if (hasOverflowMarker(inner, innerType)) {
      return { kind: "resync", reason: innerType || "missed" };
    }
    if (innerType && IGNORED_SESSION_INNER_EVENTS.has(innerType)) {
      return { kind: "ignore" };
    }
    if (innerType === "block_event") {
      return parseBlockEvent(inner, sessionId);
    }
    const innerPayload = asRecord(inner.payload) ?? inner;
    if (innerType === "block_closed" || innerType === "block_removed") {
      const blockId = normalizeBlockId(asString(innerPayload.block_id) ?? asString(inner.block_id));
      if (blockId) {
        return { kind: "block_closed", sessionId, blockId };
      }
      return { kind: "full_reconcile", reason: innerType, sessionId };
    }
    if (innerType === "block_created") {
      const creator = asString(innerPayload.creator_name) ?? asString(innerPayload.creator);
      if (creator && creator !== "com.superlogical.terminal") {
        return { kind: "ignore" };
      }
      const blockId = normalizeBlockId(asString(innerPayload.block_id) ?? asString(inner.block_id));
      const windowId = normalizeWindowId(asString(innerPayload.window_id) ?? asString(inner.window_id));
      if (blockId && windowId && sessionId) {
        return {
          kind: "block_created",
          sessionId,
          windowId,
          blockId,
          label: asString(innerPayload.label)?.trim() ?? "",
          focused: innerPayload.focused === true || innerPayload.active === true,
        };
      }
      return { kind: "full_reconcile", reason: "block_created", sessionId };
    }
    if (innerType === "block_renamed" || innerType === "block_label_changed") {
      const blockId = normalizeBlockId(asString(innerPayload.block_id) ?? asString(inner.block_id));
      const label = asString(innerPayload.label);
      if (blockId && label !== undefined) {
        return { kind: "block_label_changed", sessionId, blockId, label: label.trim() };
      }
      return { kind: "full_reconcile", reason: innerType, sessionId };
    }
    return { kind: "full_reconcile", reason: innerType || "session_event", sessionId };
  }
  return { kind: "ignore" };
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
