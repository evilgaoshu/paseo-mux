import type { PluginNotificationOpenContext } from "@getpaseo/plugin/client";
import {
  buildOverviewFocusParams,
  OVERVIEW_SCREEN_ID,
  parseMuxNotificationData,
} from "../shared/notifications.js";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import type { PaneFilter } from "./view.js";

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
