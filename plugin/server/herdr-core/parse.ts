import { basename } from "node:path";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import type { AgentInfo, AgentStatus, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { resolveLocalProcessTty, type ResolveLocalTtyDeps } from "../backend/ps-table-cache.js";
import { isPlainShellForeground } from "../shell.js";
import { toHcPaneId } from "./ids.js";

export const DEFAULT_SPACE_ID = "default";
export const DEFAULT_TAB_ID = "main";
const RAW_HC_HASH_RE = /^(?:sp|tb)[0-9a-f]{12,}$/i;
const SHELL_PS1_TITLE_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*(?:~|\/)/;
const GENERIC_STATUS_MSG_RE = /^(?:idle|working|done|ready|waiting|running|blocked|thinking|busy)\.?$/i;

export function isRawHcHashId(value: string | null | undefined): boolean {
  return typeof value === "string" && RAW_HC_HASH_RE.test(value.trim());
}

export function cleanHcLabel(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || isRawHcHashId(trimmed)) return undefined;
  return trimmed;
}

/** Parse `herdr-core` terminal `labels.where` (`"<spaceName> / <tabLabel>"`) into clean non-hash labels. */
export function parseHcWhereLabel(where: string | null | undefined): { spaceLabel?: string; tabLabel?: string } {
  const trimmed = where?.trim();
  if (!trimmed) return {};
  const sep = trimmed.indexOf(" / ");
  if (sep > 0) {
    const spaceLabel = cleanHcLabel(trimmed.slice(0, sep));
    const tabLabel = cleanHcLabel(trimmed.slice(sep + 3));
    return { ...(spaceLabel ? { spaceLabel } : {}), ...(tabLabel ? { tabLabel } : {}) };
  }
  const spaceLabel = cleanHcLabel(trimmed);
  return spaceLabel ? { spaceLabel } : {};
}

function isShellPs1Title(value: string): boolean {
  return SHELL_PS1_TITLE_RE.test(value);
}

export function pickHcTitle(term: HcTerminal, name: string | null): string | null {
  const statusTitle = term.status?.title?.trim() || null;
  if (statusTitle) return statusTitle;
  const statusMsg = term.status?.msg?.trim() || null;
  if (statusMsg && !GENERIC_STATUS_MSG_RE.test(statusMsg)) return statusMsg;
  const termTitle = term.title?.trim() || null;
  if (termTitle && !isShellPs1Title(termTitle)) return termTitle;
  return name || termTitle || null;
}

export function folderLabelFromPanes(panes: readonly PaneInfo[]): string | undefined {
  for (const pane of panes) {
    const dir = pane.foreground_cwd ?? pane.cwd;
    if (!dir) continue;
    const base = basename(dir.replace(/\/+$/, ""));
    if (base && base !== "/" && !isRawHcHashId(base)) return base;
  }
  return undefined;
}

export interface HerdrCoreSnapshot {
  panes: PaneInfo[];
  agents: AgentInfo[];
  whereLabels: { spaces: Map<string, string>; tabs: Map<string, string> };
  terminalsByPaneId: Map<string, HcTerminal>;
  processByPaneId: Map<string, PaneProcessInfo>;
  fetchedAt: number;
}

interface HcForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

export interface HcStatus {
  app?: string;
  state: string;
  kind?: string | null;
  msg?: string;
  progress?: number | null;
  title?: string;
}

export interface HcTerminal {
  address: string;
  identity?: string;
  name?: string | null;
  pid?: number | null;
  cwd?: string;
  cols?: number;
  rows?: number;
  state?: string;
  turn?: number;
  status_ms?: number | null;
  title?: string | null;
  labels?: Record<string, string>;
  reported?: boolean;
  keep?: boolean;
  foreground?: HcForeground | null;
  status?: HcStatus | null;
}

export interface HcSpaceDoc {
  id: string;
  name?: string;
  folder?: string;
  tabs?: Array<{ id: string; name?: string }>;
}

export function defaultResolveTty(pid: number, deps?: ResolveLocalTtyDeps): Promise<string | null> {
  return resolveLocalProcessTty(pid, deps);
}

/** Normalize `herdr-core` OSC 7501 `status.app` names to canonical backend/paseo-mux agent kinds. */
export function mapHcAppToAgentKind(
  app: string | null | undefined,
  probes: AgentProbeTable = getDefaultAgentProbes(),
): string | null {
  return probes.mapAppHint(app);
}

export interface HcStatusClassification {
  status: AgentStatus;
  rule:
    | "osc_idle"
    | "osc_working"
    | "osc_blocked"
    | "osc_done"
    | "osc_error_unknown"
    | "osc_unknown"
    | "osc_absent";
}

/** Classify `herdr-core` OSC 7501 status word (`idle|working|done|blocked|error`) with a static rule ID. */
export function classifyHcStatusState(status: HcStatus | null | undefined): HcStatusClassification {
  const state = status?.state;
  if (!state) return { status: "unknown", rule: "osc_absent" };
  switch (state) {
    case "idle":
      return { status: "idle", rule: "osc_idle" };
    case "working":
      return { status: "working", rule: "osc_working" };
    case "blocked":
      return { status: "blocked", rule: "osc_blocked" };
    case "done":
      return { status: "done", rule: "osc_done" };
    case "error":
      return { status: "unknown", rule: "osc_error_unknown" };
    default:
      return { status: "unknown", rule: "osc_unknown" };
  }
}

/** Map `herdr-core` status word (`idle|working|done|blocked|error`) to the backend `AgentStatus`. */
export function mapHcStatusState(status: HcStatus | null | undefined): AgentStatus {
  return classifyHcStatusState(status).status;
}

export function buildProcessInfo(term: HcTerminal, tty: string | null): PaneProcessInfo {
  const paneId = toHcPaneId(term.address);
  const fg = term.foreground;
  const shellPid = typeof term.pid === "number" && term.pid > 0 ? term.pid : null;
  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: fg ? fg.pid : null,
    tty,
    foreground_processes: fg
      ? [
          {
            pid: fg.pid,
            name: fg.name,
            argv0: fg.argv[0] ?? fg.name,
            argv: fg.argv,
            cmdline: fg.argv.join(" ") || fg.name,
            cwd: fg.cwd || term.cwd || null,
          },
        ]
      : [],
    ...(!fg && term.state !== "finished" ? { foreground_unknown: true } : {}),
  };
}

export function detectHcAgentKind(term: HcTerminal, proc: PaneProcessInfo, probes: AgentProbeTable): string | null {
  if (isPlainShellForeground(proc)) return null;
  return probes.detectFromProcess(proc) ?? probes.mapAppHint(term.status?.app);
}

export function mapKeyNameForHc(key: string): string {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "escape") return "esc";
  if (lower === "return") return "enter";
  const ctrl = /^control\+(.+)$/i.exec(trimmed);
  if (ctrl) return `ctrl+${ctrl[1]}`;
  const meta = /^meta\+(.+)$/i.exec(trimmed);
  if (meta) return `alt+${meta[1]}`;
  return trimmed;
}
