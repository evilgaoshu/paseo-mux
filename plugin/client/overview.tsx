import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/react-native";
import type { OverviewWorkspace } from "../shared/rpc.js";
import { agentLabel, availableLaunchAgents, backendOf, companionNotice, errorMessage, usageGuardBanner } from "./helpers.js";
import { classifyCache, clockSkewMs, tickIntervalMs } from "./time.js";
import {
  backendSummary,
  blockedAgents,
  filterCounts,
  flattenOverview,
  PANE_FILTERS,
  paneSections,
  workspaceMachines,
  type FlatAgent,
  type PaneFilter,
} from "./view.js";
import { BackendsSheet } from "./ui/backends-sheet.js";
import { useInstallCompanion, useOverview, useTick } from "./ui/hooks.js";
import { NewSheet } from "./ui/new-sheet.js";
import { PaneSheet } from "./ui/pane-sheet.js";
import { Banner, Button, Chip, IconButton } from "./ui/primitives.js";
import { toneColor, useStyles } from "./ui/styles.js";
import { WorkspaceSection } from "./ui/workspace-section.js";

type Sheet = { kind: "pane"; item: FlatAgent } | { kind: "new"; workspaceId: string | null } | { kind: "backends" };

const NO_WORKSPACES: readonly OverviewWorkspace[] = [];

/**
 * The Mux screen. Top to bottom: the title bar (refresh, + New) and backend status; anything that needs attention; search
 * and filter chips; then one section per backend workspace. A row's tap does the obvious thing and "⋯" holds the rest, so
 * the list itself carries no toggles.
 */
export function MuxOverviewScreen({ theme, layout, navigation }: PluginScreenProps) {
  const compact = layout.compact;
  const styles = useStyles(theme, compact);
  const { query, refresh, refreshing } = useOverview();
  const data = query.data;
  const workspaces = data?.workspaces ?? NO_WORKSPACES;
  const connected = data?.connection.status === "connected";

  const [filter, setFilter] = useState<PaneFilter>("all");
  const [search, setSearch] = useState("");
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const closeSheet = useCallback(() => setSheet(null), []);
  const openPane = useCallback((item: FlatAgent) => setSheet({ kind: "pane", item }), []);
  const openNew = useCallback((workspaceId: string | null) => setSheet({ kind: "new", workspaceId }), []);
  const showTerminals = useCallback(() => setFilter("terminals"), []);

  // Sorted and grouped only when data or the choice changes, never on a clock tick, so rows don't jump.
  const items = useMemo(() => flattenOverview(workspaces), [workspaces]);
  const counts = useMemo(() => filterCounts(items), [items]);
  const sections = useMemo(() => paneSections(workspaces, filter, search), [workspaces, filter, search]);
  const blocked = useMemo(() => blockedAgents(items), [items]);
  const multiBackend = useMemo(() => new Set(items.map((item) => backendOf(item.agent)).filter(Boolean)).size > 1, [items]);
  const workspaceList = useMemo(
    () => workspaces.map((workspace) => ({ id: workspace.workspaceId, number: workspace.number, label: workspace.label, cwd: workspace.cwd, remoteMachines: workspaceMachines(workspace) })),
    [workspaces],
  );
  const launchAgents = useMemo(() => availableLaunchAgents(data?.enabledHarnesses, data?.piEnabled), [data?.enabledHarnesses, data?.piEnabled]);

  // One clock for the whole screen, corrected by the daemon's; fast only while a cache countdown is close.
  const skew = useMemo(() => clockSkewMs(data?.serverNow, query.dataUpdatedAt), [data?.serverNow, query.dataUpdatedAt]);
  const tick = useTick(tickIntervalMs(items.map((item) => classifyCache(item.agent.cache, item.agent.status, Date.now() + skew))));
  const nowMs = useMemo(() => Date.now() + skew, [skew, tick, data]);

  // A sheet shows the pane as of the latest data, and keeps the last copy if the pane has just gone.
  const sheetItem = sheet?.kind === "pane" ? items.find((item) => item.agent.terminalId === sheet.item.agent.terminalId) ?? sheet.item : null;
  const status = backendSummary(data?.connection, data?.backends);
  const statusDot = useMemo(() => ({ color: toneColor(theme, status.tone), fontSize: 10 }), [theme, status.tone]);
  const hasPiAgents = useMemo(() => items.some(({ agent }) => agent.provider === "mux-pi" || agent.kind === "pi"), [items]);
  const companion = data ? companionNotice(data.companion, data.piEnabled, hasPiAgents) : null;
  const installCompanion = useInstallCompanion();
  const usageNotice = data ? usageGuardBanner(data.paseoUsageGuard) : null;
  const visibleFilters = PANE_FILTERS.filter(({ id }) => id === "all" || id === filter || counts[id] > 0);
  const clear = useCallback(() => { setFilter("all"); setSearch(""); }, []);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.stackTight}>
        <View style={styles.header}>
          <Text style={[styles.h1, styles.grow]} accessibilityRole="header">Mux</Text>
          <IconButton glyph={refreshing ? "…" : "↻"} label={refreshing ? "Refreshing" : "Refresh"} disabled={refreshing} onPress={refresh} styles={styles} />
          {navigation && connected ? <Button kind="primary" label="+ New" onPress={() => openNew(null)} styles={styles} /> : null}
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={`Backends: ${status.text}`} onPress={() => setSheet({ kind: "backends" })} style={styles.backendsLink}>
          <Text style={statusDot}>●</Text>
          <Text style={styles.small}>{status.text}</Text>
        </Pressable>
      </View>

      {query.error ? <Banner tone="danger" title="Couldn't load Mux" styles={styles} theme={theme}>{errorMessage(query.error)}</Banner> : null}
      {data && !connected && data.connection.status === "unavailable" ? (
        <Banner tone="danger" title="No terminal backend is reachable" styles={styles} theme={theme}
          action={<Button label="Backends" onPress={() => setSheet({ kind: "backends" })} styles={styles} />}>
          {data.connection.error}
        </Banner>
      ) : null}
      {companion ? (
        <Banner tone="warning" title={companion.title} styles={styles} theme={theme}
          action={companion.action && companion.actionLabel ? (
            <Button
              kind={companion.action === "replace" ? "destructive" : "primary"}
              label={installCompanion.isPending ? "Installing…" : companion.actionLabel}
              disabled={installCompanion.isPending}
              onPress={() => installCompanion.mutate(companion.action!)}
              styles={styles}
            />
          ) : undefined}>
          {companion.text}
        </Banner>
      ) : null}
      {usageNotice ? <Banner tone="warning" styles={styles} theme={theme}>{usageNotice}</Banner> : null}
      {data?.chatError ? <Banner tone="warning" styles={styles} theme={theme}>{`Couldn't check which agents already have a Paseo chat: ${data.chatError}`}</Banner> : null}
      {blocked.length > 0 && filter !== "blocked" ? (
        <Banner tone="warning" title={blocked.length === 1 ? "1 agent needs you" : `${blocked.length} agents need you`} styles={styles} theme={theme}
          action={<Button label="Show" onPress={() => setFilter("blocked")} styles={styles} />}>
          {blocked.slice(0, 3).map((item) => agentLabel(item.agent)).join(", ") + (blocked.length > 3 ? ", …" : "")}
        </Banner>
      ) : null}

      {connected && items.length > 0 ? (
        <View style={styles.stack}>
          <TextInput
            accessibilityLabel="Search panes"
            placeholder="Search agents, terminals, folders"
            placeholderTextColor={theme.colors.foregroundMuted}
            value={search}
            onChangeText={setSearch}
            autoCapitalize="none"
            autoCorrect={false}
            clearButtonMode="while-editing"
            style={styles.search}
          />
          <View style={styles.wrap} accessibilityRole="tablist">
            {visibleFilters.map(({ id, label }) => (
              <Chip key={id} label={label} count={counts[id]} selected={filter === id} tone={id === "blocked" ? "warning" : undefined} onPress={() => setFilter(id)} styles={styles} theme={theme} />
            ))}
          </View>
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
          nowMs={nowMs}
          multiBackend={multiBackend}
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

      <PaneSheet item={sheetItem} onClose={closeSheet} nowMs={nowMs} theme={theme} styles={styles} navigation={navigation} onChanged={refresh} />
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
        styles={styles}
      />
    </ScrollView>
  );
}
