import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentInfo, AgentStatus, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { canonicalTtyDevicePath } from "../backend/ps-table-cache.js";
import { isValidRexHost } from "./ids.js";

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

export interface HostSnapshot {
  host: string | null;
  sessions: RawRexSession[];
  windows: RawRexWindow[];
  blocks: RawRexBlock[];
  panes: PaneInfo[];
  agents: AgentInfo[];
  processByPaneId: Map<string, PaneProcessInfo>;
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

export interface RexResumeRecord {
  argv: string[];
  program: string | null;
  chosen: boolean;
  trusted: boolean | null;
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
        out.push({ argv: node, program: null, chosen: false, trusted: null });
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
      out.push({
        argv,
        program: asString(rec.program)?.trim() || null,
        chosen: rec.chosen === true,
        trusted: typeof rec.trusted === "boolean" ? rec.trusted : null,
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

export function parseProcessPayload(paneId: string, raw: unknown, fallbackCwd: string | null): PaneProcessInfo {
  const obj = asRecord(raw) ?? {};
  const childRaw = asRecord(obj.child);
  const fgRaw = asRecord(obj.foreground) ?? asRecord(obj.foreground_process);
  const fgPid = asNumber(fgRaw?.pid) ?? asNumber(obj.foreground_pid) ?? null;
  const shellPid = asNumber(childRaw?.pid) ?? asNumber(obj.shell_pid) ?? asNumber(obj.pid) ?? fgPid ?? null;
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

  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: fgPid ?? fgProcesses[0]?.pid ?? shellPid,
    tty,
    foreground_processes: fgProcesses,
  };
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
    fetchedAt: 0,
  };
}
