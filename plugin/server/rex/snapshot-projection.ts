import type {
  AgentInfo,
  PaneInfo,
  PaneProcessInfo,
  TabListResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { rollupStatus } from "../backend/shell-quote.js";
import { toRexTabId, toRexWorkspaceId } from "./ids.js";
import type { HostSnapshot, RawRexBlock, RawRexSession, RawRexWindow, RexBlockInspectState } from "./parse.js";
import type { InspectedRexBlock } from "./session-resolve.js";

export function projectWorkspaces(snap: HostSnapshot): WorkspaceListResult {
  const workspaces = snap.sessions.map((session, idx) => {
    const wsId = toRexWorkspaceId(session.id);
    const wsPanes = snap.panes.filter((p) => p.workspace_id === wsId);
    const wsWindows = snap.windows.filter((w) => w.sessionId === session.id);
    const activeWin = wsWindows.find((w) => w.active) ?? wsWindows[0];
    return {
      workspace_id: wsId,
      number: idx + 1,
      label: session.label || session.id.slice("session:".length),
      focused: wsPanes.some((p) => p.focused),
      pane_count: wsPanes.length,
      tab_count: wsWindows.length || 1,
      active_tab_id: activeWin ? toRexTabId(activeWin.id) : (wsPanes[0]?.tab_id ?? null),
      agent_status: rollupStatus(wsPanes.map((p) => p.agent_status)),
    };
  });
  return { type: "workspace_list", workspaces };
}

export function projectTabs(snap: HostSnapshot): TabListResult {
  const tabs = snap.windows.map((win) => {
    const tabId = toRexTabId(win.id);
    const tabPanes = snap.panes.filter((p) => p.tab_id === tabId);
    return {
      tab_id: tabId,
      workspace_id: toRexWorkspaceId(win.sessionId),
      number: win.index + 1,
      label: win.label || `Window ${win.index + 1}`,
      focused: win.active || tabPanes.some((p) => p.focused),
      pane_count: tabPanes.length,
      agent_status: rollupStatus(tabPanes.map((p) => p.agent_status)),
    };
  });
  return { type: "tab_list", tabs };
}

export function buildHostSnapshot(
  sessions: RawRexSession[],
  windows: RawRexWindow[],
  inspected: readonly (InspectedRexBlock | null)[],
  nowMs: number,
): HostSnapshot {
  const liveBlocks: RawRexBlock[] = [];
  const panes: PaneInfo[] = [];
  const agents: AgentInfo[] = [];
  const processByPaneId = new Map<string, PaneProcessInfo>();
  const blockStateByPaneId = new Map<string, RexBlockInspectState>();
  for (const item of inspected) {
    if (!item) continue;
    liveBlocks.push(item.state.block);
    panes.push(item.pane);
    if (item.agent) agents.push(item.agent);
    processByPaneId.set(item.pane.pane_id, item.proc);
    blockStateByPaneId.set(item.pane.pane_id, item.state);
  }
  return { sessions, windows, blocks: liveBlocks, panes, agents, processByPaneId, blockStateByPaneId, fetchedAt: nowMs };
}
