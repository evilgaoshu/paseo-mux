import { AgentInfoSchema, AgentListResultSchema, PaneListResultSchema, type AgentInfo, type PaneInfo } from "./protocol.js";
import type { BackendRequestFn } from "./pane-backend.js";

export interface ListPaneTargetsOptions {
  /** Abort the in-flight `agent.list` request. */
  signal?: AbortSignal;
  /**
   * Scope `agent.list` to the backend owning this terminal ID (`hc:`, `rex:`, `tmux:`) so a partial
   * outage on that backend throws instead of degrading to another backend's empty list.
   */
  terminalId?: string;
  /** Allow backends to reuse a short-TTL cached snapshot instead of forcing a fresh probe (read-only reconciles). */
  cached?: boolean;
  /**
   * Also list `pane.list` panes that have no detected agent (a shell, an editor, a build), as synthetic entries with
   * `agent: null`, status `unknown` and the label {@link PLAIN_PANE_LABEL}. Only the Mux screen asks: a plain pane is
   * shown there (to open as a terminal) but can never be bound to a chat.
   */
  includePlain?: boolean;
  /**
   * Pre-fetched `pane.list` entries to merge when `includePlain` is set, avoiding a redundant `pane.list` RPC
   * when the caller already fetched panes (e.g. `mux.overview`).
   */
  panes?: readonly PaneInfo[];
}

/** Shown beside a pane with no detected agent. */
export const PLAIN_PANE_LABEL = "terminal";

/**
 * Append panes that have no detected agent and are absent from `agents` as synthetic plain-pane entries
 * (`agent: null`, `agent_status: "unknown"`, `display_agent: PLAIN_PANE_LABEL`).
 */
export function mergePlainPanes(agents: readonly AgentInfo[], panes: readonly PaneInfo[]): AgentInfo[] {
  const listed = new Set(agents.map((agent) => agent.terminal_id));
  const plain = panes.filter((pane) => !pane.agent && !listed.has(pane.terminal_id)).map((pane) => AgentInfoSchema.parse({
    terminal_id: pane.terminal_id,
    name: null,
    agent: null,
    title: pane.title ?? pane.label ?? null,
    terminal_title: pane.terminal_title ?? null,
    terminal_title_stripped: pane.terminal_title_stripped ?? null,
    display_agent: PLAIN_PANE_LABEL,
    agent_status: "unknown",
    screen_detection_skipped: true,
    workspace_id: pane.workspace_id,
    tab_id: pane.tab_id,
    pane_id: pane.pane_id,
    focused: pane.focused,
    cwd: pane.cwd ?? null,
    foreground_cwd: pane.foreground_cwd ?? null,
    revision: pane.revision,
  }));
  return [...agents, ...plain];
}

/**
 * Every `agent.list` entry (any agent kind or none), plus, only when `includePlain` is set, the panes the backend lists
 * in `pane.list` but not in `agent.list`. A merged plain pane carries `agent_status: "unknown"`.
 */
export async function listPaneTargets(request: BackendRequestFn, opts: ListPaneTargetsOptions = {}): Promise<AgentInfo[]> {
  const params = {
    ...(opts.terminalId ? { terminal_id: opts.terminalId } : {}),
    ...(opts.cached ? { cached: true } : {}),
  };
  const agents = AgentListResultSchema.parse(await request("agent.list", params, { signal: opts.signal })).agents;
  if (!opts.includePlain) return agents;
  const panes = opts.panes ?? PaneListResultSchema.parse(await request("pane.list", {}, { signal: opts.signal })).panes;
  return mergePlainPanes(agents, panes);
}
