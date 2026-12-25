import type { PluginNotificationOpenContext } from "@getpaseo/plugin/client";
import {
  buildOverviewFocusParams,
  OVERVIEW_SCREEN_ID,
  parseMuxNotificationData,
} from "../shared/notifications.js";
import { muxPaneSeenRpc, type BackendsHealth } from "../shared/rpc.js";
import { agentLabel, isFinishedUnseen, type StatusTone } from "./helpers.js";
import { backendOf } from "./helpers-backend.js";
import { bucketOf, matchesFilter, type FlatAgent, type OverviewGroupBy, type PaneFilter } from "./view.js";

const VALID_PANE_FILTERS: ReadonlySet<string> = new Set<PaneFilter>([
  "all",
  "blocked",
  "finished",
  "working",
  "idle",
  "terminals",
]);

export interface ParsedOverviewParams {
  readonly filter?: PaneFilter;
  readonly focus?: string;
  readonly openAgentId?: string;
  readonly jump?: string;
}

/**
 * Handles tapping a Mux native notification:
 * - If the notification carries a bound Paseo `agentId`, marks the pane seen (without opening a viewing lease)
 *   and navigates straight to that chat; if `openAgent` throws, falls back to the Mux overview focused on the pane.
 * - Otherwise opens the Mux overview filtered and focused on the pane.
 */
export function handleNotificationOpen(context: PluginNotificationOpenContext): void {
  const data = parseMuxNotificationData(context.event.data);
  if (data?.agentId) {
    // Best-effort clear without `viewing`, so we never leave a dangling active-viewer lease.
    void Promise.resolve(context.rpc(muxPaneSeenRpc, { terminalId: data.terminalId })).catch(() => undefined);
    try {
      context.navigation.openAgent({ agentId: data.agentId });
      return;
    } catch {
      context.openScreen({
        screenId: OVERVIEW_SCREEN_ID,
        params: buildOverviewFocusParams(data.terminalId, data.kind),
      });
      return;
    }
  }
  context.openScreen({
    screenId: OVERVIEW_SCREEN_ID,
    params: buildOverviewFocusParams(data?.terminalId, data?.kind),
  });
}

/** Parse URL/screen params delivered to `MuxOverviewScreen`. */
export function parseOverviewParams(params: Record<string, string> | undefined): ParsedOverviewParams {
  if (!params) return {};
  const rawFilter = typeof params.filter === "string" ? params.filter.trim() : "";
  const filter = VALID_PANE_FILTERS.has(rawFilter) ? (rawFilter as PaneFilter) : undefined;
  const focus = typeof params.focus === "string" && params.focus.trim() ? params.focus.trim() : undefined;
  const openAgentId =
    typeof params.openAgentId === "string" && params.openAgentId.trim() ? params.openAgentId.trim() : undefined;
  const jump = typeof params.jump === "string" && params.jump.trim() ? params.jump.trim() : undefined;
  return {
    ...(filter ? { filter } : {}),
    ...(focus ? { focus } : {}),
    ...(openAgentId ? { openAgentId } : {}),
    ...(jump ? { jump } : {}),
  };
}

export interface PendingNotificationFilter {
  readonly terminalId: string;
  readonly filter: PaneFilter;
}

export interface NotificationReconcileInput {
  readonly pending: PendingNotificationFilter;
  readonly items: readonly FlatAgent[];
  readonly backends?: BackendsHealth;
  readonly sortBy: OverviewGroupBy;
  readonly idleExpanded: boolean;
}

export interface NotificationReconcilePlan {
  readonly nextFilter: PaneFilter | null;
  readonly expandIdle: boolean;
}

/** True when the backend owning `terminalId` is explicitly enabled yet currently unavailable in `backends`. */
export function isTargetBackendUnavailable(
  terminalId: string,
  backends: BackendsHealth | undefined,
): boolean {
  if (!backends) return false;
  const backend = backendOf({ terminalId });
  if (backend === "herdr-core") return Boolean(backends.herdrCore?.enabled && !backends.herdrCore.available);
  if (backend === "rex") return Boolean(backends.rex?.enabled && !backends.rex.available);
  if (backend === "tmux") return Boolean(backends.tmux.enabled && !backends.tmux.available);
  return false;
}

/**
 * One-shot filter reconciliation after landing from a notification once a healthy overview snapshot arrives:
 * - Target pane exists and no longer matches the notification's filter: switch filter to `"all"`, and if
 *   the pane lives in the collapsed Idle status bucket under status grouping, expand Idle so it is visible.
 * - Target pane exists and still matches the notification's filter: keep the filter (expanding Idle only if
 *   needed under status grouping).
 * - Target pane is absent and its backend is unavailable: switch filter to `"all"` only when no panes match
 *   the notification filter, while letting the banner report backend unavailability instead of claiming closed.
 * - Target pane is absent on a healthy snapshot: switch filter to `"all"` so the user never lands on an
 *   empty `blocked`/`finished` list.
 */
export function planNotificationFilterReconcile(
  input: NotificationReconcileInput,
): NotificationReconcilePlan {
  const target = input.items.find((item) => item.agent.terminalId === input.pending.terminalId) ?? null;
  if (target) {
    const matches = matchesFilter(target.agent, input.pending.filter);
    const shouldExpandIdle =
      input.sortBy === "status" && bucketOf(target.agent) === "idle" && !input.idleExpanded;
    return {
      nextFilter: matches ? null : "all",
      expandIdle: shouldExpandIdle,
    };
  }
  if (isTargetBackendUnavailable(input.pending.terminalId, input.backends)) {
    const anyMatch = input.items.some((item) => matchesFilter(item.agent, input.pending.filter));
    return {
      nextFilter: anyMatch ? null : "all",
      expandIdle: false,
    };
  }
  return {
    nextFilter: input.pending.filter === "all" ? null : "all",
    expandIdle: false,
  };
}

export interface FocusedBannerInput {
  readonly focusedTerminalId: string | null;
  readonly focusedItem: FlatAgent | null;
  readonly originFilter: PaneFilter | null;
  readonly hasData: boolean;
  readonly connected: boolean;
  readonly hasError: boolean;
  readonly backends?: BackendsHealth;
}

export interface FocusedBannerModel {
  readonly kind: "present" | "unavailable" | "vanished";
  readonly tone: StatusTone;
  readonly title: string;
  readonly body: string;
}

/**
 * Derive the focused-pane banner copy and tone for notification landing and jump fallbacks.
 * Never claims a pane vanished before overview data has loaded (`hasData === false`), never claims a pane
 * closed when the overview is disconnected/errored or its backend is unavailable, and never claims an
 * `unknown`-status pane was handled or is no longer waiting.
 */
export function focusedBannerState(input: FocusedBannerInput): FocusedBannerModel | null {
  const { focusedTerminalId, focusedItem, originFilter, hasData, connected, hasError, backends } = input;
  if (!focusedTerminalId) return null;

  if (focusedItem) {
    const { agent } = focusedItem;
    const title = `Focused: ${agentLabel(agent)}`;
    if (agent.plain) {
      return {
        kind: "present",
        tone: "accent",
        title,
        body: originFilter === "blocked" ? "No longer waiting · Terminal" : "Terminal",
      };
    }
    if (agent.status === "blocked") {
      return {
        kind: "present",
        tone: "warning",
        title,
        body:
          agent.pendingDecision?.kind === "question"
            ? "Waiting for an answer"
            : agent.pendingDecision?.kind === "approval"
              ? "Waiting for approval"
              : "Waiting for you",
      };
    }
    if (agent.status === "unknown") {
      return {
        kind: "present",
        tone: "accent",
        title,
        body: "Status unknown",
      };
    }
    const currentStatus = isFinishedUnseen(agent)
      ? "Finished"
      : agent.status === "working"
        ? "Working"
        : agent.status === "done"
          ? "Finished"
          : "Idle";
    return {
      kind: "present",
      tone: "accent",
      title,
      body: originFilter === "blocked" ? `No longer waiting · ${currentStatus}` : currentStatus,
    };
  }

  if (!hasData) return null;

  if (!connected || hasError || isTargetBackendUnavailable(focusedTerminalId, backends)) {
    return {
      kind: "unavailable",
      tone: "warning",
      title: "Focused pane unavailable",
      body: "Couldn't verify this pane because its backend is unavailable.",
    };
  }

  return {
    kind: "vanished",
    tone: "accent",
    title: "Pane no longer running",
    body: "This pane is no longer in the overview. The agent or terminal may have closed.",
  };
}
