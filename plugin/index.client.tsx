import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MuxOverviewScreen } from "./client/overview";
import { MuxSettings } from "./client/settings";
import { MuxSidebarItem } from "./client/sidebar";
import { MuxChatViewer } from "./client/chat-viewer";
import { MuxPendingSteersPill } from "./client/pending-steers-pill";
import { OVERVIEW_SCREEN_ID } from "./client/helpers";
import { MuxHomePill, MuxModelPill, MuxReconnectPill } from "./client/home";
import { registerWorkspaceLayout } from "./client/terminal-focus";
import { registerCrossHostViewerRpc } from "./client/cross-host-viewer";
import { ActivityGroupRow } from "./client/activity-group-row";
import { DecisionRow } from "./client/decision-row";
import { ACTIVITY_GROUP_KIND, ACTIVITY_GROUP_VERSION, ActivityGroupDataSchema } from "./shared/activity-group";
import { DECISION_ROW_KIND, DECISION_ROW_VERSION, DecisionRowSchema } from "./shared/decision";
import { muxPaneSeenRpc, muxQuotaRefreshRpc } from "./shared/rpc";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addSidebarHeaderItem({ id: "mux-agents", title: "Mux", Component: MuxSidebarItem }),
    client.addScreen({ id: OVERVIEW_SCREEN_ID, title: "Mux", Component: MuxOverviewScreen }),
    client.addSettingsScreen({
      id: "mux",
      title: "Mux",
      icon: "SquareTerminal",
      Component: MuxSettings,
    }),
    client.addCommandCenterItem({
      id: "open-mux",
      title: "Open Mux home",
      icon: "House",
      keywords: ["mux", "herdr-core", "rex", "tmux", "home", "agents", "claude", "codex", "agy", "pi", "chats", "workspaces", "panes"],
      context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: OVERVIEW_SCREEN_ID }),
    }),
    client.addTimelineRenderer({ kind: DECISION_ROW_KIND, version: DECISION_ROW_VERSION, schema: DecisionRowSchema, Component: DecisionRow }),
    client.addTimelineRenderer({ kind: ACTIVITY_GROUP_KIND, version: ACTIVITY_GROUP_VERSION, schema: ActivityGroupDataSchema, Component: ActivityGroupRow }),
    client.addCommandCenterItem({
      id: "mux-settings",
      title: "Mux settings",
      icon: "Settings",
      keywords: ["mux", "herdr-core", "rex", "tmux", "socket", "session", "backends"],
      context: "global",
      onSelect: ({ openSettings }) => openSettings("mux"),
    }),
    client.addCommandCenterItem({
      id: "mux-refresh-agy-quota",
      title: "Refresh Antigravity quota",
      icon: "Gauge",
      keywords: ["mux", "quota", "usage", "antigravity", "agy", "limit", "refresh"],
      context: "global",
      onSelect: async ({ rpc }) => {
        await rpc(muxQuotaRefreshRpc, { adapterId: "agy" });
      },
    }),
  ];
  if (typeof client.addSlashCommand === "function") {
    cleanups.push(client.addSlashCommand({
      name: "refresh-quota",
      description: "Refresh Antigravity quota",
      argumentHint: "",
      context: "agent",
      onSubmit: async ({ rpc }) => {
        await rpc(muxQuotaRefreshRpc, { adapterId: "agy" });
      },
    }));
  }
  // Keep runtime guard: Paseo 0.19.x apps strip unknown `requirements.app` and still pass `requirements.paseo >= 0.19.0`.
  if (typeof client.addComposerPillItem === "function") {
    cleanups.push(client.addComposerPillItem({ id: "mux-home", title: "Mux", Component: MuxHomePill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-model", title: "Model", Component: MuxModelPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-reconnect", title: "Reconnect", Component: MuxReconnectPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-chat-viewer", title: "Mux", Component: MuxChatViewer }));
    cleanups.push(client.addComposerPillItem({ id: "mux-pending-steers", title: "Queued", Component: MuxPendingSteersPill }));
  }
  if (typeof client.workspaceLayout === "function") {
    cleanups.push(registerWorkspaceLayout((workspaceId) => client.workspaceLayout(workspaceId)));
  }
  if (typeof client.rpc === "function") {
    cleanups.push(registerCrossHostViewerRpc((input) => client.rpc(muxPaneSeenRpc, input)));
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
