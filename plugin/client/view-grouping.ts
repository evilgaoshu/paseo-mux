import {
  agentLabel,
  backendLabel,
  isFinishedUnseen,
  type HarnessBadgeSpec,
} from "./helpers.js";
import {
  compareMuxOrder,
  LOCAL_HOST,
  type OverviewGroupBy,
  type SortDirection,
  type StatusSectionBucket,
} from "./view.js";
import type { IndexedPane } from "./view-index.js";
import type { BackendKind } from "../shared/rpc.js";

const ACTIVITY_NOW_MS = 15 * 60_000;
const ACTIVITY_HOUR_MS = 60 * 60_000;
const ACTIVITY_TODAY_MS = 24 * 60 * 60_000;

const BACKEND_RANK: Record<BackendKind, number> = { "herdr-core": 0, rex: 1, tmux: 2 };
const KNOWN_AGENT_LABELS: Record<"agy" | "claude" | "codex" | "pi", string> = {
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

export function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }) || a.localeCompare(b);
}

/** Status urgency rank for secondary ordering inside dynamic groups: blocked -> finished -> working -> idle/done -> unknown -> plain. */
function statusUrgencyRank(pane: IndexedPane): number {
  const { agent } = pane.item;
  if (agent.plain) return 5;
  if (agent.status === "blocked") return 0;
  if (isFinishedUnseen(agent)) return 1;
  if (agent.status === "working") return 2;
  if (agent.status === "idle" || agent.status === "done") return 3;
  return 4;
}

/** Compare two optional activity timestamps, always placing missing timestamps last. */
function compareActivityMs(aMs: number | null, bMs: number | null, dir: SortDirection): number {
  if (aMs === null && bMs === null) return 0;
  if (aMs === null) return 1;
  if (bMs === null) return -1;
  return dir === "desc" ? bMs - aMs : aMs - bMs;
}

export function compareGroupPanes(a: IndexedPane, b: IndexedPane, by: OverviewGroupBy, dir: SortDirection): number {
  if (by === "status") {
    const aRecency = a.stateChangedMs ?? a.activityMs;
    const bRecency = b.stateChangedMs ?? b.activityMs;
    return (
      compareActivityMs(aRecency, bRecency, "desc") ||
      compareActivityMs(a.activityMs, b.activityMs, "desc") ||
      compareText(agentLabel(a.item.agent), agentLabel(b.item.agent)) ||
      compareMuxOrder(a.item, b.item)
    );
  }
  if (by === "activity") {
    return (
      compareActivityMs(a.activityMs, b.activityMs, dir) ||
      statusUrgencyRank(a) - statusUrgencyRank(b) ||
      compareText(agentLabel(a.item.agent), agentLabel(b.item.agent)) ||
      compareMuxOrder(a.item, b.item)
    );
  }
  return (
    statusUrgencyRank(a) - statusUrgencyRank(b) ||
    compareActivityMs(a.activityMs, b.activityMs, "desc") ||
    compareText(agentLabel(a.item.agent), agentLabel(b.item.agent)) ||
    compareMuxOrder(a.item, b.item)
  );
}

export interface GroupDescriptor {
  key: string;
  title: string;
  /** Primary ordering tier; groups with `alwaysLast` remain at the bottom in both asc and desc. */
  tier: number;
  alwaysLast: boolean;
  /** 0 = local or matched Paseo host; 1 = unmatched-only remote host(s). Used by default `project` sort. */
  unmatchedTier?: number;
  /** Secondary sort string (for alphabetical dimensions). */
  sortText: string;
  /** Numeric rank within tier (for canonical backend/activity/status dimensions). */
  sortRank: number;
  agentBadge?: HarnessBadgeSpec | null;
  backendKind?: BackendKind | null;
  statusBucket?: StatusSectionBucket | null;
}

export function groupDescriptorForPane(pane: IndexedPane, by: OverviewGroupBy, referenceNowMs: number): GroupDescriptor {
  switch (by) {
    case "status": {
      const { agent } = pane.item;
      if (agent.plain) {
        return { key: "terminals", title: "Terminals", tier: 0, alwaysLast: false, sortText: "Terminals", sortRank: 5, statusBucket: "terminals" };
      }
      if (agent.status === "blocked") {
        return { key: "blocked", title: "Needs you", tier: 0, alwaysLast: false, sortText: "Needs you", sortRank: 0, statusBucket: "blocked" };
      }
      if (isFinishedUnseen(agent)) {
        return { key: "finished", title: "Finished", tier: 0, alwaysLast: false, sortText: "Finished", sortRank: 1, statusBucket: "finished" };
      }
      if (agent.status === "working") {
        return { key: "working", title: "Working", tier: 0, alwaysLast: false, sortText: "Working", sortRank: 2, statusBucket: "working" };
      }
      if (agent.status === "idle" || agent.status === "done") {
        return { key: "idle", title: "Idle", tier: 0, alwaysLast: false, sortText: "Idle", sortRank: 3, statusBucket: "idle" };
      }
      return { key: "unknown", title: "Status unknown", tier: 0, alwaysLast: false, sortText: "Status unknown", sortRank: 4, statusBucket: "unknown" };
    }
    case "project":
      return {
        key: pane.project.key,
        title: pane.project.name,
        tier: pane.project.isFallback ? 1 : 0,
        alwaysLast: pane.project.isFallback,
        sortText: pane.project.name,
        sortRank: pane.project.isFallback ? pane.item.workspace.number : 0,
      };
    case "host": {
      const isLocal = pane.host === LOCAL_HOST;
      return {
        key: pane.host,
        title: pane.host,
        tier: isLocal ? 0 : 1,
        alwaysLast: false,
        sortText: pane.host,
        sortRank: isLocal ? 0 : 1,
      };
    }
    case "agent": {
      if (pane.item.agent.plain || !pane.agentBadge) {
        return {
          key: "plain",
          title: "Terminals",
          tier: 2,
          alwaysLast: true,
          sortText: "Terminals",
          sortRank: 2,
          agentBadge: null,
        };
      }
      if (pane.agentBadge.id !== "generic") {
        const label = KNOWN_AGENT_LABELS[pane.agentBadge.id];
        return {
          key: `known:${pane.agentBadge.id}`,
          title: label,
          tier: 0,
          alwaysLast: false,
          sortText: label,
          sortRank: 0,
          agentBadge: { ...pane.agentBadge, label },
        };
      }
      const label = pane.agentBadge.label;
      return {
        key: `generic:${label.toLowerCase()}`,
        title: label,
        tier: 1,
        alwaysLast: false,
        sortText: label,
        sortRank: 1,
        agentBadge: pane.agentBadge,
      };
    }
    case "backend": {
      const kind = pane.backend;
      if (!kind) {
        return {
          key: "unknown",
          title: "Other",
          tier: 1,
          alwaysLast: true,
          sortText: "Other",
          sortRank: 99,
          backendKind: null,
        };
      }
      const label = backendLabel(kind);
      return {
        key: kind,
        title: label,
        tier: 0,
        alwaysLast: false,
        sortText: label,
        sortRank: BACKEND_RANK[kind],
        backendKind: kind,
      };
    }
    case "activity": {
      const { agent } = pane.item;
      if (!agent.plain && agent.status === "working") {
        return { key: "active-now", title: "Active now", tier: 0, alwaysLast: false, sortText: "Active now", sortRank: 0 };
      }
      if (pane.activityMs !== null) {
        const delta = Math.max(0, referenceNowMs - pane.activityMs);
        if (delta <= ACTIVITY_NOW_MS) {
          return { key: "active-now", title: "Active now", tier: 0, alwaysLast: false, sortText: "Active now", sortRank: 0 };
        }
        if (delta <= ACTIVITY_HOUR_MS) {
          return { key: "last-hour", title: "Last hour", tier: 0, alwaysLast: false, sortText: "Last hour", sortRank: 1 };
        }
        if (delta <= ACTIVITY_TODAY_MS) {
          return { key: "today", title: "Today", tier: 0, alwaysLast: false, sortText: "Today", sortRank: 2 };
        }
        return { key: "earlier", title: "Earlier", tier: 0, alwaysLast: false, sortText: "Earlier", sortRank: 3 };
      }
      return { key: "no-activity", title: "No recent activity", tier: 1, alwaysLast: true, sortText: "No recent activity", sortRank: 4 };
    }
  }
}

export function compareGroupDescriptors(a: GroupDescriptor, b: GroupDescriptor, by: OverviewGroupBy, dir: SortDirection): number {
  if (by === "project") {
    const unmatchedDiff = (a.unmatchedTier ?? 0) - (b.unmatchedTier ?? 0);
    if (unmatchedDiff !== 0) return unmatchedDiff;
  }
  if (a.alwaysLast !== b.alwaysLast) return Number(a.alwaysLast) - Number(b.alwaysLast);
  if (a.alwaysLast && b.alwaysLast) {
    return compareText(a.sortText, b.sortText) || a.sortRank - b.sortRank;
  }
  const factor = dir === "asc" ? 1 : -1;
  switch (by) {
    case "status":
      return factor * (a.sortRank - b.sortRank);
    case "project":
      return factor * compareText(a.sortText, b.sortText);
    case "host":
      return factor * (a.tier - b.tier || compareText(a.sortText, b.sortText));
    case "agent":
      return factor * (a.tier - b.tier || compareText(a.sortText, b.sortText));
    case "backend":
      return factor * (a.sortRank - b.sortRank);
    case "activity":
      // Activity ranks are ordered newest (0) -> oldest (3), so desc (newest first) sorts ascending by rank.
      return (dir === "desc" ? 1 : -1) * (a.sortRank - b.sortRank);
  }
}
