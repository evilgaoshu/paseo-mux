import { readlink } from "node:fs/promises";
import { basename } from "node:path";
import { isAgyProcess } from "../harness/agy/adapter.js";
import { isClaudeProcess } from "../harness/claude/adapter.js";
import { isCodexProcess } from "../harness/codex/adapter.js";
import { isPiProcess } from "../harness/pi/adapter.js";
import { BackendError } from "../backend/types.js";
import type { AgentInfo, AgentStatus, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { toHcPaneId } from "./ids.js";

/** Default TTL (ms) for caching `HerdrCoreClient` snapshots and serving `pane.process_info({ cached: true })`. */
export const DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS = 1200;
export const DEFAULT_SPACE_ID = "default";
export const DEFAULT_TAB_ID = "main";

const RAW_HC_HASH_RE = /^(?:sp|tb)[0-9a-f]{12,}$/i;
const SHELL_PS1_TITLE_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*(?:~|\/)/;
const GENERIC_STATUS_MSG_RE = /^(?:idle|working|done|ready|waiting|running|blocked|thinking|busy)\.?$/i;

export interface HerdrCoreSnapshot {
  panes: PaneInfo[];
  agents: AgentInfo[];
  whereLabels: { spaces: Map<string, string>; tabs: Map<string, string> };
  terminalsByPaneId: Map<string, HcTerminal>;
  processByPaneId: Map<string, PaneProcessInfo>;
  fetchedAt: number;
}

export interface HerdrCoreStatusInfo {
  available: boolean;
  socketPath: string;
  version: string | null;
  liveTerminals: number;
  diagnostic?: string;
}

export interface HcForeground {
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

export interface HcPendingLaunch {
  name: string;
  kind: string;
  startedAt: number;
}

export function sanitizeBracketedPasteText(text: string): string {
  return text.replace(/\x1b\[20[01]~|\0/g, "");
}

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

export async function defaultResolveTty(pid: number): Promise<string | null> {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const target = await readlink(`/proc/${pid}/fd/0`);
    return target.startsWith("/dev/pts/") || target.startsWith("/dev/tty") ? target : null;
  } catch {
    return null;
  }
}

/** Normalize `herdr-core` OSC 7501 `status.app` names to canonical the backend/paseo-mux agent kinds. */
export function mapHcAppToAgentKind(app: string | null | undefined): string | null {
  if (!app) return null;
  switch (app.trim().toLowerCase()) {
    case "antigravity":
    case "antigravity-cli":
    case "agy":
      return "agy";
    case "claude-code":
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "pi":
      return "pi";
    case "opencode":
      return "opencode";
    case "omp":
      return "omp";
    default:
      return app.trim().toLowerCase() || null;
  }
}

/** Map `herdr-core` status word (`idle|working|done|blocked|error`) to the backend `AgentStatus`. */
export function mapHcStatusState(status: HcStatus | null | undefined): AgentStatus {
  switch (status?.state) {
    case "idle":
      return "idle";
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    default:
      return "unknown";
  }
}

export function buildProcessInfo(term: HcTerminal, tty: string | null): PaneProcessInfo {
  const paneId = toHcPaneId(term.address);
  const fg = term.foreground;
  return {
    pane_id: paneId,
    shell_pid: typeof term.pid === "number" && term.pid > 0 ? term.pid : null,
    foreground_process_group_id: fg ? fg.pid : typeof term.pid === "number" && term.pid > 0 ? term.pid : null,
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
  };
}

export function detectHcAgentKind(term: HcTerminal, proc: PaneProcessInfo): string | null {
  const fromApp = mapHcAppToAgentKind(term.status?.app);
  if (fromApp) return fromApp;
  if (isAgyProcess(proc)) return "agy";
  if (isClaudeProcess(proc)) return "claude";
  if (isCodexProcess(proc)) return "codex";
  if (isPiProcess(proc)) return "pi";
  return null;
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

export function rollupStatus(statuses: readonly AgentStatus[]): AgentStatus {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("working")) return "working";
  if (statuses.includes("done")) return "done";
  if (statuses.includes("idle")) return "idle";
  return "unknown";
}

export function posixQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function mapAgentExecutable(kind: string, args: readonly string[]): string[] {
  switch (kind) {
    case "claude":
      return ["claude", ...args];
    case "codex": {
      // Per `hc --skill`: Codex must run with `--no-daemon` so commands execute inside the hc terminal.
      const hasNoDaemon = args.includes("--no-daemon");
      return hasNoDaemon ? ["codex", ...args] : ["codex", "--no-daemon", ...args];
    }
    case "agy":
      return ["agy", ...args];
    case "pi":
      return ["pi", ...args];
    default:
      throw new BackendError("unsupported_agent_kind", `Unsupported herdr-core agent kind: ${kind}`);
  }
}
