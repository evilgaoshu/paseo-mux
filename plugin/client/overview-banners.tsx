import type { ReactNode } from "react";
import { View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import type { HookAgentStatus, MuxOverview } from "../shared/rpc.js";
import { agentLabel, errorMessage, type CompanionNotice } from "./helpers.js";
import { optionalExport, type OverviewFocusState } from "./overview-focus.js";
import { ACTION_JUMP_NEXT_BLOCKED } from "./shortcuts.js";
import type { FlatAgent, PaneFilter } from "./view.js";
import { BlockedBannerRow, BlockedBannerSingleBody } from "./ui/blocked-banner.js";
import type { useInstallCompanion } from "./ui/hooks.js";
import { Banner, Button } from "./ui/primitives.js";
import type { Styles } from "./ui/styles.js";
import { UsageGuardBanner } from "./ui/usage-guard-banner.js";

export interface OverviewBannersProps {
  data: MuxOverview | undefined;
  connected: boolean;
  queryError: unknown;
  refreshing: boolean;
  refreshAll: () => void;
  openBackends: () => void;
  outdatedHooks?: readonly HookAgentStatus[];
  openHooks?: () => void;
  companionBanner: CompanionNotice | null;
  replacingCompanion: boolean;
  confirmingReplaceCompanion: boolean;
  setConfirmReplaceCompanion: (next: boolean) => void;
  installCompanion: ReturnType<typeof useInstallCompanion>;
  focus: OverviewFocusState;
  filter: PaneFilter;
  blocked: readonly FlatAgent[];
  skew: number;
  compact: boolean;
  theme: PluginScreenProps["theme"];
  styles: Styles;
  navigation: PluginScreenProps["navigation"];
  openPane: (item: FlatAgent) => void;
}

/**
 * Renders the overview's attention and status banners in priority order. Returned as an element fragment (not a nested
 * component type) so the FlatList header updates in place and keeps shallow element traversal identical.
 */
export function renderOverviewBanners({
  data,
  connected,
  queryError,
  refreshing,
  refreshAll,
  openBackends,
  outdatedHooks,
  openHooks,
  companionBanner,
  replacingCompanion,
  confirmingReplaceCompanion,
  setConfirmReplaceCompanion,
  installCompanion,
  focus,
  filter,
  blocked,
  skew,
  compact,
  theme,
  styles,
  navigation,
  openPane,
}: OverviewBannersProps): ReactNode {
  const Shortcut = optionalExport(PaseoUi, "Shortcut");
  const {
    focusedBanner,
    focusedItem,
    focusedActions,
    focusedOpenInFlight,
    focusedRemoteStatus,
    openAgentHandle,
    dismissFocused,
    setFilter,
    openBlockedItem,
    showAllBlocked,
  } = focus;

  return (
    <>
      {queryError ? (
        <Banner
          tone="danger"
          title="Couldn't load Mux"
          styles={styles}
          theme={theme}
          action={<Button label={refreshing ? "Retrying…" : "Retry"} disabled={refreshing} onPress={refreshAll} styles={styles} />}
        >
          {errorMessage(queryError)}
        </Banner>
      ) : null}
      {data && !connected && data.connection.status === "unavailable" ? (
        <Banner tone="danger" title="No terminal backend is reachable" styles={styles} theme={theme}
          action={<Button label="Backends" onPress={openBackends} styles={styles} />}>
          {data.connection.error}
        </Banner>
      ) : null}
      {outdatedHooks && outdatedHooks.length > 0 && openHooks ? (
        <Banner
          tone="warning"
          title="Session hooks are outdated"
          styles={styles}
          theme={theme}
          action={<Button label="Review hooks" onPress={openHooks} styles={styles} />}
        >
          {`Outdated session hooks for ${outdatedHooks.map((agent) => agent.label).join(", ")}. Review files and update when ready.`}
        </Banner>
      ) : null}
      {companionBanner ? (
        <Banner tone="warning" title={companionBanner.title} styles={styles} theme={theme}
          action={companionBanner.action && companionBanner.actionLabel && !confirmingReplaceCompanion ? (
            <Button
              kind={replacingCompanion ? "destructive" : "primary"}
              label={installCompanion.isPending ? (replacingCompanion ? "Replacing…" : "Installing…") : companionBanner.actionLabel}
              disabled={installCompanion.isPending}
              onPress={replacingCompanion ? () => setConfirmReplaceCompanion(true) : () => installCompanion.mutate(companionBanner.action!)}
              styles={styles}
            />
          ) : undefined}>
          {companionBanner.text}
        </Banner>
      ) : null}
      {confirmingReplaceCompanion ? (
        <Banner
          tone="danger"
          title="Replace existing file?"
          styles={styles}
          theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={installCompanion.isPending ? "Replacing…" : "Replace"}
                disabled={installCompanion.isPending}
                onPress={() => {
                  if (installCompanion.isPending) return;
                  installCompanion.mutate("replace", { onSuccess: () => setConfirmReplaceCompanion(false) });
                }}
                styles={styles}
              />
              <Button
                kind="outline"
                label="Cancel"
                disabled={installCompanion.isPending}
                onPress={() => setConfirmReplaceCompanion(false)}
                styles={styles}
              />
            </>
          )}
        >
          {`This overwrites the existing file${data?.companion?.path ? ` at ${data.companion.path}` : ""} with this plugin's Pi input companion. Any custom contents in that file will be lost.`}
        </Banner>
      ) : null}
      <UsageGuardBanner guard={data?.paseoUsageGuard} styles={styles} theme={theme} />
      {data?.chatError ? <Banner tone="warning" styles={styles} theme={theme}>{`Couldn't check which agents already have a Paseo chat: ${data.chatError}`}</Banner> : null}
      {focusedBanner ? (
        <Banner
          tone={focusedBanner.tone}
          title={focusedBanner.title}
          styles={styles}
          theme={theme}
          action={
            focusedBanner.kind === "present" && focusedItem ? (
              <>
                {focusedActions?.openAgent && navigation && openAgentHandle ? (
                  <Button
                    kind="primary"
                    label={focusedOpenInFlight ? "Opening…" : "Open chat"}
                    disabled={focusedOpenInFlight}
                    onPress={() => openAgentHandle.open(focusedItem.agent, agentLabel(focusedItem.agent))}
                    styles={styles}
                  />
                ) : focusedActions?.remoteLoading ? (
                  <Button
                    kind="primary"
                    label={focusedRemoteStatus?.kind === "loading" ? `Checking ${focusedRemoteStatus.hostLabel}…` : "Checking remote…"}
                    disabled
                    onPress={() => {}}
                    styles={styles}
                  />
                ) : null}
                <Button label="Details" onPress={() => openPane(focusedItem)} styles={styles} />
                <Button kind="outline" label="Dismiss" onPress={dismissFocused} styles={styles} />
              </>
            ) : (
              <>
                {filter !== "all" ? (
                  <Button label="Show all" onPress={() => setFilter("all")} styles={styles} />
                ) : null}
                <Button kind="outline" label="Dismiss" onPress={dismissFocused} styles={styles} />
              </>
            )
          }
        >
          {focusedBanner.body}
        </Banner>
      ) : null}
      {blocked.length > 0 && filter !== "blocked" ? (
        <Banner
          tone="warning"
          title={blocked.length === 1 ? "1 agent needs you" : `${blocked.length} agents need you`}
          styles={styles}
          theme={theme}
          action={
            blocked.length === 1 ? (
              <>
                <Button kind="primary" label="Open" onPress={() => openBlockedItem(blocked[0]!)} styles={styles} />
                {!compact && Shortcut ? <Shortcut action={ACTION_JUMP_NEXT_BLOCKED} /> : null}
              </>
            ) : blocked.length > 3 ? (
              <>
                <Button label={`Show all ${blocked.length}`} onPress={showAllBlocked} styles={styles} />
                {!compact && Shortcut ? <Shortcut action={ACTION_JUMP_NEXT_BLOCKED} /> : null}
              </>
            ) : !compact && Shortcut ? (
              <Shortcut action={ACTION_JUMP_NEXT_BLOCKED} />
            ) : undefined
          }
        >
          {blocked.length === 1 ? (
            <BlockedBannerSingleBody item={blocked[0]!} skewMs={skew} styles={styles} />
          ) : (
            <View style={styles.bannerList}>
              {blocked.slice(0, 3).map((item) => (
                <BlockedBannerRow
                  key={item.agent.terminalId}
                  item={item}
                  skewMs={skew}
                  onPress={openBlockedItem}
                  theme={theme}
                  styles={styles}
                />
              ))}
            </View>
          )}
        </Banner>
      ) : null}
    </>
  );
}
