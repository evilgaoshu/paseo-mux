import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { BackendError } from "../backend/types.js";
import type { AgentInfo, AgentStatus, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { isValidRexBlockId, isValidRexHost, isValidRexWindowId } from "./ids.js";

export interface RexStatusInfo {
  installed: boolean;
  running: boolean;
  version: string | null;
  sessions: number;
  blocks: number;
  diagnostic?: string;
}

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

export interface RexProgramStatus {
  app?: string | null;
  state?: string | null;
  kind?: string | null;
  title?: string | null;
  msg?: string | null;
  progress?: number | null;
}

export interface RexPendingLaunch {
  name: string;
  kind: string;
  startedAt: number;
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

export function rollupStatus(statuses: readonly AgentStatus[]): AgentStatus {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("working")) return "working";
  if (statuses.includes("done")) return "done";
  if (statuses.includes("idle")) return "idle";
  return "unknown";
}

export function mapAgentExecutable(kind: string, extraArgs: readonly string[]): string[] {
  const k = kind.trim().toLowerCase();
  switch (k) {
    case "claude":
    case "claude-code":
      return ["claude", ...extraArgs];
    case "codex":
      return ["codex", ...extraArgs];
    case "agy":
    case "antigravity":
    case "antigravity-cli":
      return ["agy", ...extraArgs];
    case "pi":
      return ["pi", ...extraArgs];
    default:
      throw new BackendError("unsupported_agent_kind", `Unsupported Rex agent kind: ${kind}`);
  }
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

export function extractResumeArgvs(raw: unknown): string[][] {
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

export function parseProcessPayload(paneId: string, raw: unknown, fallbackCwd: string | null): PaneProcessInfo {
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

export async function defaultReadProcArgv(pid: number): Promise<string[] | null> {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`);
    const parts = raw.toString("utf8").split("\0").filter((s) => s.length > 0);
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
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

export function parseWindowsAndEmbeddedBlocks(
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
