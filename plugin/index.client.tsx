import type { PluginClientContext } from "@getpaseo/plugin/client";
import { HerdrOverviewScreen } from "./client/overview";
import { HerdrSettings } from "./client/settings";
import { HerdrSidebarItem } from "./client/sidebar";
import { OVERVIEW_SCREEN_ID } from "./client/helpers";
import { registerHerdrHome } from "./client/home";
import { DecisionRow } from "./client/decision-row";
import { DECISION_ROW_KIND, DECISION_ROW_VERSION, DecisionRowSchema } from "./shared/decision";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addSidebarHeaderItem({ id: "herdr-agents", title: "Mux", Component: HerdrSidebarItem }),
    client.addScreen({ id: OVERVIEW_SCREEN_ID, title: "Mux", Component: HerdrOverviewScreen }),
    client.addSettingsScreen({
      id: "herdr",
      title: "Mux",
      icon: "SquareTerminal",
      Component: HerdrSettings,
    }),
    client.addCommandCenterItem({
      id: "open-herdr",
      title: "Open Mux home",
      icon: "House",
      keywords: ["mux", "herdr", "rex", "tmux", "home", "agents", "claude", "codex", "agy", "pi", "chats", "workspaces", "panes"],
      context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: OVERVIEW_SCREEN_ID }),
    }),
    registerHerdrHome(client),
    client.addTimelineRenderer({ kind: DECISION_ROW_KIND, version: DECISION_ROW_VERSION, schema: DecisionRowSchema, Component: DecisionRow }),
    client.addCommandCenterItem({
      id: "herdr-settings",
      title: "Mux settings",
      icon: "Settings",
      keywords: ["mux", "herdr", "rex", "tmux", "socket", "session", "backends"],
      context: "global",
      onSelect: ({ openSettings }) => openSettings("herdr"),
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
