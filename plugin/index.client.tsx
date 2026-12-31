import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MuxOverviewScreen } from "./client/overview";
import { MuxSettings } from "./client/settings";
import { MuxSidebarItem, MuxWorkspaceRowBadge } from "./client/sidebar";
import { MuxChatViewer } from "./client/chat-viewer";
import { MuxPendingSteersPill } from "./client/pending-steers-pill";
import { OVERVIEW_SCREEN_ID } from "./client/helpers";
import { MuxHomePill, MuxReconnectPill, MuxTerminalPill } from "./client/home";
import { MuxClosePanelPill } from "./client/close-panel-pill";
import { MuxGoalPill } from "./client/goal-pill";
import { MuxCurrentChatPill } from "./client/current-chat-pill";
import { MuxBackendLabel } from "./client/backend-label";
import { handleNotificationOpen } from "./client/notifications";
import { registerMuxActionsAndKeybindings, runQuotaRefresh } from "./client/shortcuts";
import { registerWorkspaceLayout } from "./client/terminal-focus";
import { registerCrossHostAliasesReader, registerCrossHostViewerRpc, registerCrossHostViewerSubscribe } from "./client/cross-host-viewer";
import { registerOverviewSubscriber } from "./client/overview-subscription";
import { registerViewerSubscriber } from "./client/viewer-subscription";
import { ActivityGroupRow } from "./client/activity-group-row";
import { DecisionRow } from "./client/decision-row";
import { ACTIVITY_GROUP_KIND, ACTIVITY_GROUP_VERSION, ActivityGroupDataSchema } from "./shared/activity-group";
import { DECISION_ROW_KIND, DECISION_ROW_VERSION, DecisionRowSchema } from "./shared/decision";
import { muxOverviewSub, muxPaneSeenRpc, muxPaneViewingSub } from "./shared/rpc";
import { muxSettings } from "./shared/settings";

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
    ...registerMuxActionsAndKeybindings(client),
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
  ];
  if (typeof client.addWorkspaceRowBadgeItem === "function") {
    cleanups.push(client.addWorkspaceRowBadgeItem({
      id: "mux-attention",
      title: "Mux agents",
      icon: "SquareTerminal",
      Component: MuxWorkspaceRowBadge,
    }));
  }
  if (typeof client.onNotificationOpen === "function") {
    cleanups.push(client.onNotificationOpen(handleNotificationOpen));
  }
  if (typeof client.addSlashCommand === "function") {
    cleanups.push(client.addSlashCommand({
      name: "refresh-quota",
      description: "Refresh Antigravity quota",
      argumentHint: "",
      context: "agent",
      onSubmit: async ({ rpc }) => {
        await runQuotaRefresh(rpc);
      },
    }));
  }
  // Keep runtime guard: Paseo 0.19.x apps strip unknown `requirements.app` and still pass `requirements.paseo >= 0.19.0`.
  if (typeof client.addComposerPillItem === "function") {
    cleanups.push(client.addComposerPillItem({ id: "mux-home", title: "Mux", Component: MuxHomePill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-terminal", title: "Terminal", Component: MuxTerminalPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-reconnect", title: "Reconnect", Component: MuxReconnectPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-current-chat", title: "Open current chat", Component: MuxCurrentChatPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-close-panel", title: "Close panel", Component: MuxClosePanelPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-goal", title: "Goal", Component: MuxGoalPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-pending-steers", title: "Queued", Component: MuxPendingSteersPill }));
    cleanups.push(client.addComposerPillItem({ id: "mux-chat-viewer", title: "Mux", Component: MuxChatViewer }));
  }
  if (typeof client.addComposerItem === "function") {
    cleanups.push(client.addComposerItem({ id: "mux-backend", Component: MuxBackendLabel }));
  }
  if (typeof client.workspaceLayout === "function") {
    cleanups.push(registerWorkspaceLayout((workspaceId) => client.workspaceLayout(workspaceId)));
  }
  if (typeof client.rpc === "function") {
    cleanups.push(registerCrossHostViewerRpc((input) => client.rpc(muxPaneSeenRpc, input)));
    const readSettingsRpc = settingsRpc(muxSettings.id).read;
    cleanups.push(
      registerCrossHostAliasesReader(async () => {
        const result = await client.rpc(readSettingsRpc, {});
        if (result?.status !== "ready") return null;
        const parsed = muxSettings.schema.safeParse(result.values);
        return parsed.success ? parsed.data.remoteHostAliases : null;
      }),
    );
  }
  if (typeof client.subscribe === "function") {
    cleanups.push(
      registerOverviewSubscriber((input, onEvent, options) =>
        client.subscribe(muxOverviewSub, input, onEvent, options),
      ),
    );
    cleanups.push(
      registerViewerSubscriber((input, onEvent, options) =>
        client.subscribe(muxPaneViewingSub, input, onEvent, options),
      ),
    );
    cleanups.push(
      registerCrossHostViewerSubscribe((input, onEvent, options) =>
        client.subscribe(muxPaneViewingSub, input, onEvent, options),
      ),
    );
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
