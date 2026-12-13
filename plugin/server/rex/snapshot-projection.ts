import type {
  AgentInfo,
  PaneInfo,
  PaneProcessInfo,
  TabListResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { rollupStatus } from "../backend/shell-quote.js";
import { toRexTabId, toRexWorkspaceId } from "./ids.js";
import type {
  HostSnapshot,
  RawRexBlock,
  RawRexSession,
  RawRexWindow,
  RexBlockInspectState,
} from "./parse.js";
import type { InspectedRexBlock } from "./session-resolve.js";

export function markHostSnapshotStale(snap: HostSnapshot, fetchedAt?: number): HostSnapshot {
  const panes = snap.panes.map((p) => (p.stale ? p : { ...p, stale: true }));
  const agents = snap.agents.map((a) => (a.stale ? a : { ...a, stale: true }));
  return {
    ...snap,
    panes,
    agents,
    stale: true,
    lastFreshAt: snap.lastFreshAt ?? snap.fetchedAt,
    ...(fetchedAt !== undefined ? { fetchedAt } : {}),
  };
}

export function projectWorkspaces(snap: HostSnapshot): WorkspaceListResult {
  const workspaces = snap.sessions.map((session, idx) => {
    const wsId = toRexWorkspaceId(session.id, session.host);
    const wsPanes = snap.panes.filter((p) => p.workspace_id === wsId);
    const wsWindows = snap.windows.filter((w) => w.host === session.host && w.sessionId === session.id);
    const activeWin = wsWindows.find((w) => w.active) ?? wsWindows[0];
    return {
      workspace_id: wsId,
      number: idx + 1,
      label: session.label || session.id.slice("session:".length),
      focused: wsPanes.some((p) => p.focused),
      pane_count: wsPanes.length,
      tab_count: wsWindows.length || 1,
      active_tab_id: activeWin ? toRexTabId(activeWin.id, session.host) : (wsPanes[0]?.tab_id ?? null),
      agent_status: rollupStatus(wsPanes.map((p) => p.agent_status)),
    };
  });
  return { type: "workspace_list", workspaces };
}

export function projectTabs(snap: HostSnapshot): TabListResult {
  const tabs = snap.windows.map((win) => {
    const wsId = toRexWorkspaceId(win.sessionId, win.host);
    const tabId = toRexTabId(win.id, win.host);
    const tabPanes = snap.panes.filter((p) => p.tab_id === tabId);
    return {
      tab_id: tabId,
      workspace_id: wsId,
      number: win.index + 1,
      label: win.label || `Window ${win.index + 1}`,
      focused: win.active || tabPanes.some((p) => p.focused),
      pane_count: tabPanes.length,
      agent_status: rollupStatus(tabPanes.map((p) => p.agent_status)),
    };
  });
  return { type: "tab_list", tabs };
}

export function mergeHostSnapshots(snaps: readonly HostSnapshot[], fetchedAt: number): HostSnapshot {
  const sessions: RawRexSession[] = [];
  const windows: RawRexWindow[] = [];
  const blocks: RawRexBlock[] = [];
  const panes: PaneInfo[] = [];
  const agents: AgentInfo[] = [];
  const processByPaneId = new Map<string, PaneProcessInfo>();
  const blockStateByPaneId = new Map<string, RexBlockInspectState>();
  for (const snap of snaps) {
    sessions.push(...snap.sessions);
    windows.push(...snap.windows);
    blocks.push(...snap.blocks);
    panes.push(...snap.panes);
    agents.push(...snap.agents);
    for (const [k, v] of snap.processByPaneId) processByPaneId.set(k, v);
    for (const [k, v] of snap.blockStateByPaneId) blockStateByPaneId.set(k, v);
  }
  return {
    host: null,
    sessions,
    windows,
    blocks,
    panes,
    agents,
    processByPaneId,
    blockStateByPaneId,
    fetchedAt,
  };
}

export function buildHostSnapshot(
  host: string | null,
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
  const allBlocksStale = panes.length > 0 && panes.every((p) => p.stale);
  let lastFreshAt = nowMs;
  if (allBlocksStale) {
    let oldestOrigin = nowMs;
    for (const state of blockStateByPaneId.values()) {
      if (typeof state.lastFreshAt === "number" && state.lastFreshAt > 0) {
        oldestOrigin = Math.min(oldestOrigin, state.lastFreshAt);
      }
    }
    lastFreshAt = oldestOrigin;
  }
  return {
    host,
    sessions,
    windows,
    blocks: liveBlocks,
    panes,
    agents,
    processByPaneId,
    blockStateByPaneId,
    fetchedAt: nowMs,
    lastFreshAt,
    ...(allBlocksStale ? { stale: true } : {}),
  };
}
