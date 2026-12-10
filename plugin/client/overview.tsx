import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, RefreshControl, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { OverviewWorkspace } from "../shared/rpc.js";
import { agentLabel, availableLaunchAgents, backendLabel, companionNotice, degradedInputNotice, errorMessage, isLocalPiAgent, offersPiInputEnable, showCompanionBanner, usageGuardBanner } from "./helpers.js";
import { clockSkewMs } from "./time.js";
import {
  availableBackends,
  availableHosts,
  backendCounts,
  backendSummary,
  blockedAgents,
  filterCounts,
  flattenOverview,
  hostCounts,
  LOCAL_HOST,
  matchesBackend,
  matchesHost,
  PANE_FILTERS,
  paneSections,
  workspaceMachines,
  type BackendFilter,
  type FlatAgent,
  type HostFilter,
  type PaneFilter,
} from "./view.js";
import { BackendsSheet } from "./ui/backends-sheet.js";
import { useInstallCompanion, useOverview, useRemoteHosts } from "./ui/hooks.js";
import { NewSheet } from "./ui/new-sheet.js";
import { PaneSheet } from "./ui/pane-sheet.js";
import { Badge, Banner, Button, Chip, HostIcon, IconButton } from "./ui/primitives.js";
import { toneColor, useStyles } from "./ui/styles.js";
import { WorkspaceSection } from "./ui/workspace-section.js";

type Sheet = { kind: "pane"; item: FlatAgent } | { kind: "new"; workspaceId: string | null } | { kind: "backends" };

const NO_WORKSPACES: readonly OverviewWorkspace[] = [];

/**
 * The Mux screen. Top to bottom: the title bar (refresh, + New) and backend status; anything that needs attention; search
 * and filter chips; then one section per backend workspace. A row's tap does the obvious thing and "⋯" holds the rest, so
 * the list itself carries no toggles.
 */
export function MuxOverviewScreen({ host, theme, layout, navigation, params }: PluginScreenProps) {
  const compact = layout.compact;
  const styles = useStyles(theme, compact);
  const { query, refresh, refreshing } = useOverview();
  const data = query.data;
  const workspaces = data?.workspaces ?? NO_WORKSPACES;
  const connected = data?.connection.status === "connected";

  const [filter, setFilter] = useState<PaneFilter>("all");
  const [hostFilter, setHostFilter] = useState<HostFilter>("all");
  const [backendFilter, setBackendFilter] = useState<BackendFilter>("all");
  const [search, setSearch] = useState("");
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const closeSheet = useCallback(() => setSheet(null), []);
  // The "Refresh Antigravity quota" command opens this screen on the Backends sheet, where the result is shown.
  const sheetParam = params?.sheet;
  const refreshQuotaKey = params?.refreshQuota ?? null;
  useEffect(() => {
    if (sheetParam === "backends") setSheet({ kind: "backends" });
  }, [sheetParam, refreshQuotaKey]);
  const openPane = useCallback((item: FlatAgent) => setSheet({ kind: "pane", item }), []);
  const openNew = useCallback((workspaceId: string | null) => setSheet({ kind: "new", workspaceId }), []);
  const showTerminals = useCallback(() => setFilter("terminals"), []);

  // Sorted and grouped only when data or the choice changes, never on a clock tick, so rows don't jump.
  const items = useMemo(() => flattenOverview(workspaces), [workspaces]);
  const hosts = useMemo(() => availableHosts(workspaces), [workspaces]);
  const activeHost: HostFilter = hostFilter === "all" || hosts.includes(hostFilter) ? hostFilter : "all";
  // Remote hosts poll only within the Host filter: none under "local", just the chosen one under a remote host.
  const remoteHosts = useRemoteHosts(workspaces, host?.id ?? null, activeHost);
  const refreshRemote = remoteHosts.refreshRemote;
  // The refresh button and Retry re-probe the remote hosts in the Host filter too. A row or sheet action (`onChanged`)
  // refreshes only this daemon's overview: a cross-host bind refetches its own host, and a local action changes nothing remote.
  const refreshAll = useCallback(() => {
    refresh();
    refreshRemote();
  }, [refresh, refreshRemote]);
  const multiHost = hosts.length > 1;
  const backends = useMemo(() => availableBackends(workspaces, data?.backends), [workspaces, data?.backends]);
  const activeBackend: BackendFilter = backendFilter === "all" || backends.includes(backendFilter) ? backendFilter : "all";
  const multiBackend = backends.length > 1;
  const scopedItems = useMemo(
    () => items.filter((item) => matchesHost(item.agent, activeHost) && matchesBackend(item.agent, activeBackend, item.workspace)),
    [items, activeHost, activeBackend],
  );
  const counts = useMemo(() => filterCounts(scopedItems), [scopedItems]);
  const perHostCounts = useMemo(() => hostCounts(workspaces, hosts, filter, activeBackend), [workspaces, hosts, filter, activeBackend]);
  const perBackendCounts = useMemo(() => backendCounts(workspaces, backends, filter, activeHost), [workspaces, backends, filter, activeHost]);
  const sections = useMemo(() => paneSections(workspaces, filter, search, activeHost, activeBackend), [workspaces, filter, search, activeHost, activeBackend]);
  const blocked = useMemo(() => blockedAgents(items), [items]);
  const workspaceList = useMemo(
    () => workspaces.map((workspace) => ({ id: workspace.workspaceId, number: workspace.number, label: workspace.label, cwd: workspace.cwd, remoteMachines: workspaceMachines(workspace) })),
    [workspaces],
  );
  const launchAgents = useMemo(() => availableLaunchAgents(data?.enabledHarnesses, data?.piEnabled), [data?.enabledHarnesses, data?.piEnabled]);

  // Daemon clock offset passed down to leaf clocks so ticking never re-renders the screen or unchanged sections.
  const skew = useMemo(() => clockSkewMs(data?.serverNow, query.dataUpdatedAt), [data?.serverNow, query.dataUpdatedAt]);

  // A sheet shows the pane as of the latest data, and keeps the last copy if the pane has just gone.
  const sheetItem = sheet?.kind === "pane" ? items.find((item) => item.agent.terminalId === sheet.item.agent.terminalId) ?? sheet.item : null;
  const status = backendSummary(data?.connection, data?.backends, {
    error: query.error,
    lastUpdatedAt: query.dataUpdatedAt,
  });
  const hasPiAgents = useMemo(() => items.some(({ agent }) => isLocalPiAgent(agent)), [items]);
  const companion = data ? companionNotice(data.companion, data.piEnabled, hasPiAgents) : null;
  const canEnablePiInput = Boolean(companion?.action);
  // Compact rows move inline action chips into PaneSheet, so outdated/foreign companion banners stay on the overview.
  const companionOnRows = useMemo(
    () => !compact && sections.some((section) => section.items.some(({ agent }) => offersPiInputEnable(agent, companion))),
    [compact, sections, companion],
  );
  const companionBanner = showCompanionBanner(data?.companion, companion, companionOnRows) ? companion : null;
  const degradedBanner = useMemo(() => degradedInputNotice(items, data?.companion), [items, data?.companion]);
  const installCompanion = useInstallCompanion();
  const [confirmReplaceCompanion, setConfirmReplaceCompanion] = useState(false);
  const replacingCompanion = companionBanner?.action === "replace";
  const confirmingReplaceCompanion = replacingCompanion && confirmReplaceCompanion;
  useEffect(() => {
    if (!replacingCompanion) setConfirmReplaceCompanion(false);
  }, [replacingCompanion]);
  const usageNotice = data ? usageGuardBanner(data.paseoUsageGuard) : null;
  const visibleFilters = PANE_FILTERS.filter(({ id }) => id === "all" || id === filter || counts[id] > 0);
  const clear = useCallback(() => { setFilter("all"); setHostFilter("all"); setBackendFilter("all"); setSearch(""); }, []);
  const clearSearch = useCallback(() => setSearch(""), []);

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={refreshAll}
          tintColor={theme.colors.foregroundMuted}
          colors={[theme.colors.accent]}
        />
      }
    >
      <View style={styles.stackTight}>
        <View style={styles.header}>
          <Text style={[styles.h1, styles.grow]} accessibilityRole="header">Mux</Text>
          <IconButton glyph={refreshing ? "…" : "↻"} label={refreshing ? "Refreshing" : "Refresh"} disabled={refreshing} onPress={refreshAll} styles={styles} />
          {navigation && connected ? <Button kind="primary" label="+ New" onPress={() => openNew(null)} styles={styles} /> : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Backends: ${status.text}`}
          onPress={() => setSheet({ kind: "backends" })}
          hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
          style={({ pressed }) => [styles.backendsLink, pressed && styles.pressed]}
        >
          <Badge label={status.text} tone={status.tone} dot styles={styles} />
        </Pressable>
      </View>

      {query.error ? (
        <Banner
          tone="danger"
          title="Couldn't load Mux"
          styles={styles}
          theme={theme}
          action={<Button label={refreshing ? "Retrying…" : "Retry"} disabled={refreshing} onPress={refreshAll} styles={styles} />}
        >
          {errorMessage(query.error)}
        </Banner>
      ) : null}
      {data && !connected && data.connection.status === "unavailable" ? (
        <Banner tone="danger" title="No terminal backend is reachable" styles={styles} theme={theme}
          action={<Button label="Backends" onPress={() => setSheet({ kind: "backends" })} styles={styles} />}>
          {data.connection.error}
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
      {degradedBanner ? (
        <Banner tone="warning" title={degradedBanner.title} styles={styles} theme={theme}>
          {degradedBanner.text}
        </Banner>
      ) : null}
      {usageNotice ? <Banner tone="warning" styles={styles} theme={theme}>{usageNotice}</Banner> : null}
      {data?.chatError ? <Banner tone="warning" styles={styles} theme={theme}>{`Couldn't check which agents already have a Paseo chat: ${data.chatError}`}</Banner> : null}
      {blocked.length > 0 && filter !== "blocked" ? (
        <Banner tone="warning" title={blocked.length === 1 ? "1 agent needs you" : `${blocked.length} agents need you`} styles={styles} theme={theme}
          action={<Button label="Show" onPress={() => { setFilter("blocked"); setHostFilter("all"); setBackendFilter("all"); }} styles={styles} />}>
          {blocked.slice(0, 3).map((item) => agentLabel(item.agent)).join(", ") + (blocked.length > 3 ? ", …" : "")}
        </Banner>
      ) : null}

      {connected && items.length > 0 ? (
        <View style={styles.stack}>
          <View style={styles.searchBox}>
            <TextInput
              accessibilityLabel="Search panes"
              placeholder="Search agents, terminals, hosts, folders"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={search}
              onChangeText={setSearch}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="never"
              style={styles.search}
            />
            {search.length > 0 ? (
              <IconButton glyph="×" label="Clear search" onPress={clearSearch} styles={styles} />
            ) : null}
          </View>
          <View style={styles.filterRow} accessibilityRole="tablist" accessibilityLabel="Status">
            <Text style={styles.filterLabel}>Status</Text>
            {visibleFilters.map(({ id, label }) => (
              <Chip key={id} label={label} count={counts[id]} selected={filter === id} tone={id === "blocked" ? "warning" : id === "finished" ? "success" : undefined} onPress={() => setFilter(id)} accessibilityRole="tab" styles={styles} theme={theme} />
            ))}
          </View>
          {multiHost ? (
            <View style={styles.filterRow} accessibilityRole="tablist" accessibilityLabel="Host">
              <Text style={styles.filterLabel}>Host</Text>
              <Chip
                key="all"
                label="All"
                count={perHostCounts.all ?? 0}
                selected={activeHost === "all"}
                onPress={() => setHostFilter("all")}
                accessibilityRole="tab"
                styles={styles}
                theme={theme}
              />
              {hosts.map((host) => {
                const remote = host !== LOCAL_HOST;
                const selected = activeHost === host;
                const iconColor = selected ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
                return (
                  <Chip
                    key={host}
                    label={host}
                    count={perHostCounts[host] ?? 0}
                    selected={selected}
                    icon={<HostIcon remote={remote} color={iconColor} size={12} />}
                    onPress={() => setHostFilter(host)}
                    accessibilityRole="tab"
                    styles={styles}
                    theme={theme}
                  />
                );
              })}
            </View>
          ) : null}
          {multiBackend ? (
            <View style={styles.filterRow} accessibilityRole="tablist" accessibilityLabel="Backend">
              <Text style={styles.filterLabel}>Backend</Text>
              <Chip
                key="all"
                label="All"
                count={perBackendCounts.all ?? 0}
                selected={activeBackend === "all"}
                onPress={() => setBackendFilter("all")}
                accessibilityRole="tab"
                styles={styles}
                theme={theme}
              />
              {backends.map((backend) => (
                <Chip
                  key={backend}
                  label={backendLabel(backend)}
                  count={perBackendCounts[backend] ?? 0}
                  selected={activeBackend === backend}
                  onPress={() => setBackendFilter(backend)}
                  accessibilityRole="tab"
                  styles={styles}
                  theme={theme}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {!data && !query.error ? <Text style={styles.muted}>Loading…</Text> : null}

      {connected && workspaces.length === 0 ? (
        <View style={[styles.card, styles.empty]}>
          <Text style={styles.strong}>No workspaces yet</Text>
          <Text style={[styles.muted, { textAlign: "center" }]}>Start Claude Code, Codex, Antigravity or Pi in a folder, or open a terminal.</Text>
          {navigation ? <Button kind="primary" label="+ New" onPress={() => openNew(null)} styles={styles} /> : null}
        </View>
      ) : null}

      {connected && workspaces.length > 0 && sections.length === 0 ? (
        <View style={[styles.card, styles.empty]}>
          <Text style={styles.muted}>{search.trim() ? `Nothing matches “${search.trim()}”.` : "Nothing here right now."}</Text>
          <Button label="Show everything" onPress={clear} styles={styles} />
        </View>
      ) : null}

      {sections.map((section) => (
        <WorkspaceSection
          key={section.workspace.id}
          section={section}
          skewMs={skew}
          multiHost={multiHost}
          canEnablePiInput={canEnablePiInput}
          remoteHosts={remoteHosts}
          compact={compact}
          theme={theme}
          styles={styles}
          navigation={navigation}
          onChanged={refresh}
          onMore={openPane}
          onNew={openNew}
          onShowTerminals={showTerminals}
        />
      ))}

      <PaneSheet item={sheetItem} onClose={closeSheet} skewMs={skew} companion={companion} remoteHosts={remoteHosts} theme={theme} styles={styles} navigation={navigation} onChanged={refresh} />
      <NewSheet
        open={sheet?.kind === "new"}
        initialWorkspaceId={sheet?.kind === "new" ? sheet.workspaceId : null}
        workspaces={workspaceList}
        launchAgents={launchAgents}
        onClose={closeSheet}
        theme={theme}
        styles={styles}
        navigation={navigation}
        onChanged={refresh}
      />
      <BackendsSheet
        open={sheet?.kind === "backends"}
        onClose={closeSheet}
        connection={data?.connection ?? null}
        backends={data?.backends}
        agyEnabled={data?.enabledHarnesses?.agy !== false}
        refreshQuotaKey={refreshQuotaKey}
        styles={styles}
      />
    </ScrollView>
  );
}
