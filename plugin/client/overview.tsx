import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { FlatList, Loading } from "@getpaseo/plugin/client/ui";
import type { BackendsHealth, OverviewWorkspace } from "../shared/rpc.js";
import { availableLaunchAgents, companionNotice, isLocalPiAgent, offersPiInputEnable, showCompanionBanner } from "./helpers.js";
import { renderOverviewBanners } from "./overview-banners.js";
import { renderOverviewControls } from "./overview-controls.js";
import { useOptionalTick, useOverviewFocus } from "./overview-focus.js";
import { effectiveOverviewSort, getOverviewState, reconcileOverviewState, setOverviewState } from "./overview-state.js";
import { TICK_FAST_MS, TICK_SLOW_MS } from "./time.js";
import {
  availableBackends,
  availableHosts,
  blockedAgents,
  DEFAULT_OVERVIEW_SORT,
  LOCAL_HOST,
  parseTimestampMs,
  workspaceMachines,
  type BackendFilter,
  type FlatAgent,
  type HostFilter,
  type OverviewSort,
  type PaneFilter,
} from "./view.js";
import { chipCounts, filterCountsOf, indexOverview } from "./view-index.js";
import {
  groupedSectionsOf,
  type PaneSection,
  type SectionNewTarget,
} from "./view-sections.js";
import { backendSummary } from "./view-summary.js";
import { BackendsSheet } from "./ui/backends-sheet.js";
import { FilterSheet } from "./ui/filter-sheet.js";
import { isFocusOutlineSuppressed, recordBlurEvent, recordFocusEvent } from "./ui/focus-visible.js";
import { useInstallCompanion, useOverview, useRemoteHosts, useSessionHooksStatus } from "./ui/hooks.js";
import { HooksSheet } from "./ui/hooks-sheet.js";
import { NewSheet } from "./ui/new-sheet.js";
import { EMPTY_SECTIONS, rawClockSkewMs, stabilizeSections, stabilizeSkewMs } from "./ui/overview-stability.js";
import { PaneSheet } from "./ui/pane-sheet.js";
import { Badge, Button } from "./ui/primitives.js";
import { RefreshButton } from "./ui/refresh-button.js";
import { SortSheet } from "./ui/sort-sheet.js";
import { SPACE, useStyles, type Styles, type WebPressableState } from "./ui/styles.js";
import { WorkspaceSection } from "./ui/workspace-section.js";

type Sheet =
  | { kind: "pane"; item: FlatAgent }
  | { kind: "new"; workspaceId: string | null; target?: SectionNewTarget | null }
  | { kind: "backends" }
  | { kind: "hooks" }
  | { kind: "filter" }
  | { kind: "sort" };

const NO_WORKSPACES: readonly OverviewWorkspace[] = [];

/**
 * Foreground-gated 1-minute clock mounted ONLY when `sort.by === "activity"` so recency buckets
 * (`Active now` / `Last hour` / `Today` / `Earlier`) age while idle with zero wire pushes and zero
 * screen-level `useTick` calls under non-activity groupings.
 */
const ACTIVITY_BUCKET_TICK_MS = 60_000;

function ActivityBucketClock({ onTick }: { onTick: (tick: number) => void }) {
  const tick = useOptionalTick(ACTIVITY_BUCKET_TICK_MS);
  useEffect(() => {
    if (tick > 0) onTick(tick);
  }, [tick, onTick]);
  return null;
}

/**
 * Memoized leaf clock for the header's backend/reconnect status pill: ticks ONLY while
 * `reconnecting && lastUpdatedAt > 0` so elapsed reconnect time updates without re-rendering
 * `MuxOverviewScreen`, `FlatList`, `WorkspaceSection`, or `PaneRow`.
 */
export const OverviewStatusBadge = memo(function OverviewStatusBadge({
  connection,
  backends,
  error,
  reconnecting,
  lastUpdatedAt,
  onOpenBackends,
  styles,
}: {
  connection: { status: "connected" } | { status: "unavailable" } | null | undefined;
  backends: BackendsHealth | undefined;
  error: unknown;
  reconnecting: boolean;
  lastUpdatedAt: number;
  onOpenBackends(): void;
  styles: Styles;
}) {
  const nowMs = Date.now();
  const hasUpdatedAt = typeof lastUpdatedAt === "number" && lastUpdatedAt > 0;
  const elapsed = hasUpdatedAt ? Math.max(0, nowMs - lastUpdatedAt) : 0;
  const tickInterval = reconnecting && hasUpdatedAt ? (elapsed < 60_000 ? TICK_FAST_MS : TICK_SLOW_MS) : null;
  useOptionalTick(tickInterval);
  const status = backendSummary(connection, backends, {
    error,
    reconnecting,
    lastUpdatedAt,
    nowMs,
  });
  const accessibilityLabel = status.downText
    ? `Backends: ${status.text}; unavailable: ${status.downText}`
    : `Backends: ${status.text}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onOpenBackends}
      onFocus={recordFocusEvent}
      onBlur={recordBlurEvent}
      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.backendsLink,
        { maxWidth: "100%" as const },
        hovered && styles.hovered,
        focused && !isFocusOutlineSuppressed() && styles.focused,
        pressed && styles.pressed,
      ]}
    >
      {/* The full backend list is the point of this pill: wrap it (3 backends overflow a phone) rather than cut it with "…". */}
      {status.downText ? (
        <View style={styles.backendsStatusGroup}>
          <Badge label={status.text} tone={status.tone} dot wrap styles={styles} />
          <Badge label={status.downText} tone="warning" dot wrap chevron styles={styles} />
        </View>
      ) : (
        <Badge label={status.text} tone={status.tone} dot wrap chevron styles={styles} />
      )}
    </Pressable>
  );
});

/** A section's stable list key: keeps its cell (and scroll place) across refetches and filter changes. */
function sectionKey(section: PaneSection): string {
  return section.key ?? section.workspace.id;
}

/** The space between workspace sections (the list's cells can't use `gap`; see `styles.overviewContent`). */
function SectionGap() {
  return <View style={{ height: SPACE.lg }} />;
}

/**
 * The Mux screen. Top to bottom: the toolbar (backend status, refresh, + New); anything that needs attention; search
 * and filter chips; then one section per backend workspace. A row's tap does the obvious thing and "⋯" holds the rest, so
 * the list itself carries no toggles. Everything above the sections is the list's header; the sections are its virtualized
 * cells, so a large overview only mounts the workspaces near the viewport.
 */
export function MuxOverviewScreen({ host, theme, layout, navigation, params }: PluginScreenProps) {
  const compact = layout.compact;
  const styles = useStyles(theme, compact);
  const hostId = host?.id ?? null;
  const { query, refresh, refreshing, freshness } = useOverview(hostId);
  const data = query.data;
  const workspaces = data?.workspaces ?? NO_WORKSPACES;
  const connected = data?.connection.status === "connected";
  const stale = freshness?.stale ?? false;
  const reconnecting = freshness?.reconnecting ?? false;
  const staleReason = freshness?.reason ?? null;

  const initialPersisted = useMemo(() => getOverviewState(hostId), [hostId]);
  const [filter, setFilterState] = useState<PaneFilter>(() => initialPersisted.filter);
  const [hostFilter, setHostFilterState] = useState<HostFilter>(() => initialPersisted.hostFilter);
  const [backendFilter, setBackendFilterState] = useState<BackendFilter>(() => initialPersisted.backendFilter);
  const [search, setSearchState] = useState<string>(() => initialPersisted.search);
  const [searchFocused, setSearchFocused] = useState(false);
  const [sort, setSortState] = useState<OverviewSort>(() => initialPersisted.sort);
  const [sortExplicit, setSortExplicitState] = useState<boolean>(() => Boolean(initialPersisted.sortExplicit));
  const [idleExpanded, setIdleExpandedState] = useState<boolean>(() => Boolean(initialPersisted.idleExpanded));
  const lastHostIdRef = useRef<string | null>(hostId);
  useEffect(() => {
    if (lastHostIdRef.current === hostId) return;
    lastHostIdRef.current = hostId;
    const saved = getOverviewState(hostId);
    setFilterState(saved.filter);
    setHostFilterState(saved.hostFilter);
    setBackendFilterState(saved.backendFilter);
    setSearchState(saved.search);
    setSortState(saved.sort);
    setSortExplicitState(Boolean(saved.sortExplicit));
    setIdleExpandedState(Boolean(saved.idleExpanded));
  }, [hostId]);

  const applyFilter = useCallback((next: PaneFilter) => {
    setFilterState(next);
    setOverviewState(hostId, { filter: next });
  }, [hostId]);
  const setHostFilter = useCallback((next: HostFilter) => {
    setHostFilterState(next);
    setOverviewState(hostId, { hostFilter: next });
  }, [hostId]);
  const setBackendFilter = useCallback((next: BackendFilter) => {
    setBackendFilterState(next);
    setOverviewState(hostId, { backendFilter: next });
  }, [hostId]);
  const setSearch = useCallback((next: string) => {
    setSearchState(next);
    setOverviewState(hostId, { search: next });
  }, [hostId]);
  const setSort = useCallback((next: OverviewSort) => {
    setSortState(next);
    setSortExplicitState(true);
    setOverviewState(hostId, { sort: next, sortExplicit: true });
  }, [hostId]);
  const toggleIdleExpanded = useCallback(() => {
    const next = !idleExpanded;
    setIdleExpandedState(next);
    setOverviewState(hostId, { idleExpanded: next });
  }, [hostId, idleExpanded]);
  const expandIdle = useCallback(() => {
    setIdleExpandedState(true);
    setOverviewState(hostId, { idleExpanded: true });
  }, [hostId]);

  const [sheet, setSheet] = useState<Sheet | null>(null);
  const closeSheet = useCallback(() => setSheet(null), []);
  const openPane = useCallback((item: FlatAgent) => setSheet({ kind: "pane", item }), []);
  const openNew = useCallback((workspaceId: string | null, target?: SectionNewTarget | null) => {
    setSheet({ kind: "new", workspaceId, target: target ?? null });
  }, []);
  const openSort = useCallback(() => setSheet({ kind: "sort" }), []);
  const openFilter = useCallback(() => setSheet({ kind: "filter" }), []);
  const openBackends = useCallback(() => setSheet({ kind: "backends" }), []);
  const openHooks = useCallback(() => setSheet({ kind: "hooks" }), []);
  const hooksStatus = useSessionHooksStatus();
  const outdatedHooks = useMemo(
    () =>
      Array.isArray(hooksStatus.data?.agents)
        ? hooksStatus.data.agents.filter((agent) => agent.state === "outdated")
        : [],
    [hooksStatus.data?.agents],
  );

  // Panes are flattened, sorted and grouped once per data change, never on a clock tick, so rows don't jump; the counts,
  // chips and visible sections only filter that, and `items` is the same flat list (in the overview's order).
  const index = useMemo(() => indexOverview(workspaces), [workspaces]);
  const items = index.items;
  const hosts = useMemo(() => availableHosts(workspaces), [workspaces]);
  const activeHost: HostFilter = hostFilter === "all" || hosts.includes(hostFilter) ? hostFilter : "all";
  const multiHost = hosts.length > 1;
  const backends = useMemo(() => availableBackends(workspaces, data?.backends), [workspaces, data?.backends]);
  const activeBackend: BackendFilter = backendFilter === "all" || backends.includes(backendFilter) ? backendFilter : "all";
  const multiBackend = backends.length > 1;
  const hasData = Boolean(data);
  useEffect(() => {
    if (!hasData) return;
    const current = { filter, hostFilter, backendFilter, search, sort, sortExplicit, idleExpanded };
    const reconciled = reconcileOverviewState(current, hosts, backends);
    if (reconciled === current) return;
    if (reconciled.hostFilter !== hostFilter) {
      setHostFilterState(reconciled.hostFilter);
      setOverviewState(hostId, { hostFilter: reconciled.hostFilter });
    }
    if (reconciled.backendFilter !== backendFilter) {
      setBackendFilterState(reconciled.backendFilter);
      setOverviewState(hostId, { backendFilter: reconciled.backendFilter });
    }
  }, [hasData, filter, hostFilter, backendFilter, search, sort, sortExplicit, idleExpanded, hosts, backends, hostId]);
  // Remote hosts poll only within the Host and Backend filters: none under "local", just the chosen one under a remote
  // host, none under tmux, and only machines with panes on the chosen backend under herdr-core or Rex.
  const remoteHosts = useRemoteHosts(workspaces, hostId, activeHost, activeBackend, hasData);
  const refreshRemote = remoteHosts.refreshRemote;
  // The refresh button and Retry re-probe the remote hosts in those filters too (a host out of scope is only marked stale,
  // and refetches once back in scope). A row or sheet action (`onChanged`) refreshes only this daemon's overview: a
  // cross-host bind refetches its own host, and a local action changes nothing remote.
  const refreshAll = useCallback(() => {
    refresh();
    refreshRemote();
  }, [refresh, refreshRemote]);
  const counts = useMemo(
    () => filterCountsOf(index, activeHost, activeBackend),
    [index, activeHost, activeBackend],
  );
  const chips = useMemo(
    () => chipCounts(index, hosts, backends, filter, activeHost, activeBackend),
    [index, hosts, backends, filter, activeHost, activeBackend],
  );
  const perHostCounts = chips.hosts;
  const perBackendCounts = chips.backends;
  // Daemon clock offset passed down to leaf clocks so ticking never re-renders the screen or unchanged sections.
  // Dead-banded (±1 s) so per-poll network/event-loop jitter does not invalidate React.memo on WorkspaceSection / PaneRow.
  const prevSkewRef = useRef<number | null>(null);
  const skew = useMemo(() => {
    const next = stabilizeSkewMs(prevSkewRef.current, rawClockSkewMs(data?.serverNow, query.dataUpdatedAt));
    prevSkewRef.current = next;
    return next ?? 0;
  }, [data?.serverNow, query.dataUpdatedAt]);

  // Compact defaults to status-first grouping while wide defaults to project; an explicit SortSheet choice always wins
  // for this host's session and is preserved across compact <-> wide layout transitions.
  const effectiveSort = useMemo(
    () => effectiveOverviewSort({ sort, sortExplicit }, compact),
    [sort, sortExplicit, compact],
  );
  // When all panes close and only empty workspaces remain, the sort bar is hidden; fall back to `project` so empty workspaces stay reachable.
  const activeSort: OverviewSort = items.length > 0 ? effectiveSort : DEFAULT_OVERVIEW_SORT;
  const [activityTick, setActivityTick] = useState(0);
  useEffect(() => {
    if (activeSort.by !== "activity") setActivityTick(0);
  }, [activeSort.by]);
  const referenceNowMs = useMemo(() => {
    if (activeSort.by !== "activity") return undefined;
    const snapshotNow = parseTimestampMs(data?.serverNow) ?? (query.dataUpdatedAt > 0 ? query.dataUpdatedAt : undefined);
    if (activityTick === 0) return snapshotNow;
    const liveNow = Date.now() + skew;
    return snapshotNow !== undefined ? Math.max(snapshotNow, liveNow) : liveNow;
  }, [activeSort.by, data?.serverNow, query.dataUpdatedAt, activityTick, skew]);
  const prevSectionsRef = useRef<readonly PaneSection[]>(EMPTY_SECTIONS);
  const unmatchedHosts = useMemo(() => {
    const unmatched = new Set<string>();
    for (const machine of hosts) {
      if (machine === LOCAL_HOST) continue;
      if (!remoteHosts.supported || remoteHosts.byMachine.get(machine)?.kind === "unmatched") {
        unmatched.add(machine);
      }
    }
    return unmatched;
  }, [hosts, remoteHosts]);
  const sections = useMemo(() => {
    const next = groupedSectionsOf(index, filter, search, activeHost, activeBackend, activeSort, {
      referenceNowMs,
      unmatchedHosts,
    });
    const stabilized = stabilizeSections(prevSectionsRef.current, next);
    prevSectionsRef.current = stabilized;
    return stabilized;
  }, [index, filter, search, activeHost, activeBackend, activeSort, referenceNowMs, unmatchedHosts]);
  const blocked = useMemo(() => blockedAgents(items), [items]);
  const workspaceList = useMemo(
    () => workspaces.map((workspace) => ({
      id: workspace.workspaceId,
      number: workspace.number,
      label: workspace.label,
      cwd: workspace.cwd,
      ...(workspace.backend ? { backend: workspace.backend } : {}),
      remoteMachines: workspaceMachines(workspace),
    })),
    [workspaces],
  );
  const launchAgents = useMemo(() => availableLaunchAgents(data?.enabledHarnesses, data?.piEnabled), [data?.enabledHarnesses, data?.piEnabled]);

  // A sheet shows the pane as of the latest data, and keeps the last copy if the pane has just gone.
  const sheetItem = sheet?.kind === "pane" ? items.find((item) => item.agent.terminalId === sheet.item.agent.terminalId) ?? sheet.item : null;
  const hasPiAgents = useMemo(() => items.some(({ agent }) => isLocalPiAgent(agent)), [items]);
  const companion = data ? companionNotice(data.companion, data.piEnabled, hasPiAgents) : null;
  const canEnablePiInput = Boolean(companion?.action);
  // Compact rows move inline action chips into PaneSheet, so outdated/foreign companion banners stay on the overview.
  const companionOnRows = useMemo(
    () => !compact && sections.some((section) => section.items.some(({ agent }) => offersPiInputEnable(agent, companion))),
    [compact, sections, companion],
  );
  const companionBanner = showCompanionBanner(data?.companion, companion, companionOnRows) ? companion : null;
  const installCompanion = useInstallCompanion();
  const [confirmReplaceCompanion, setConfirmReplaceCompanion] = useState(false);
  const replacingCompanion = companionBanner?.action === "replace";
  const confirmingReplaceCompanion = replacingCompanion && confirmReplaceCompanion;
  useEffect(() => {
    if (!replacingCompanion) setConfirmReplaceCompanion(false);
  }, [replacingCompanion]);

  const focus = useOverviewFocus({
    params,
    navigation,
    hasData,
    connected,
    hasError: Boolean(query.error),
    backends: data?.backends,
    items,
    blocked,
    activeSortBy: activeSort.by,
    idleExpanded,
    remoteHosts,
    refresh,
    refreshAll,
    applyFilter,
    setHostFilter,
    setBackendFilter,
    setSearch,
    expandIdle,
  });
  const { dismissFocused } = focus;
  const clear = useCallback(() => {
    dismissFocused();
    applyFilter("all");
    setHostFilter("all");
    setBackendFilter("all");
    setSearch("");
  }, [dismissFocused, applyFilter, setHostFilter, setBackendFilter, setSearch]);
  const clearSearch = useCallback(() => setSearch(""), [setSearch]);
  const handleSearchFocus = useCallback(() => setSearchFocused(true), []);
  const handleSearchBlur = useCallback(() => setSearchFocused(false), []);

  // Under status grouping, Idle starts collapsed unless the user expanded it for this session, explicitly filtered to
  // Idle, or typed a search query. When filter === "idle" or search is active, Idle is forced open and non-collapsible
  // so there is no dead collapse button. `unknown` status is a separate bucket and is never collapsed.
  const canCollapseIdle = filter !== "idle" && search.trim().length === 0;
  const idleCollapsed = canCollapseIdle && !idleExpanded;

  // A new function whenever anything a section shows changes, which is also what tells the (pure) list to re-render its
  // mounted cells; the memoized WorkspaceSection then skips the sections whose props are unchanged.
  const renderSection = useCallback(
    ({ item: section }: { item: PaneSection }) => {
      const isCollapsibleIdle =
        canCollapseIdle && activeSort.by === "status" && section.groupBy === "status" && section.statusBucket === "idle";
      return (
        <WorkspaceSection
          section={section}
          skewMs={skew}
          multiHost={multiHost}
          multiBackend={multiBackend}
          canEnablePiInput={canEnablePiInput}
          hideRemoteFootnote
          collapsible={isCollapsibleIdle}
          collapsed={isCollapsibleIdle ? idleCollapsed : false}
          onToggleCollapse={isCollapsibleIdle ? toggleIdleExpanded : undefined}
          remoteHosts={remoteHosts}
          compact={compact}
          theme={theme}
          styles={styles}
          navigation={navigation}
          onChanged={refresh}
          onMore={openPane}
          onNew={openNew}
        />
      );
    },
    [canCollapseIdle, activeSort.by, idleCollapsed, toggleIdleExpanded, skew, multiHost, multiBackend, canEnablePiInput, remoteHosts, compact, theme, styles, navigation, refresh, openPane, openNew],
  );

  // Passed as elements, not component types, so a re-render updates the header in place: the search box keeps its focus.
  const header = (
    <View style={styles.overviewHeader}>
      <View style={styles.header}>
        <View style={styles.grow}>
          <OverviewStatusBadge
            connection={data?.connection}
            backends={data?.backends}
            error={query.error}
            reconnecting={reconnecting}
            lastUpdatedAt={query.dataUpdatedAt}
            onOpenBackends={openBackends}
            styles={styles}
          />
        </View>
        <Button kind="outline" label="Hooks" onPress={openHooks} styles={styles} />
        <RefreshButton refreshing={refreshing} failed={Boolean(query.error)} onPress={refreshAll} styles={styles} theme={theme} compact={compact} />
        {navigation && connected ? <Button kind="primary" label="+ New" onPress={() => openNew(null)} styles={styles} /> : null}
      </View>

      {renderOverviewBanners({
        data,
        connected,
        queryError: query.error,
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
      })}

      {connected && items.length > 0
        ? renderOverviewControls({
            search,
            searchFocused,
            setSearch,
            clearSearch,
            handleSearchFocus,
            handleSearchBlur,
            filter,
            setFilter: focus.setFilter,
            counts,
            activeHost,
            setHostFilter,
            activeBackend,
            setBackendFilter,
            activeSort,
            openFilter,
            openSort,
            compact,
            theme,
            styles,
          })
        : null}
    </View>
  );

  // Shown below the header only while there are no sections; the three cases never overlap.
  const emptyState = !data && !query.error ? (
    <View style={styles.loadingState} accessibilityLabel="Loading Mux" accessibilityState={{ busy: true }} aria-busy={true}>
      <Loading />
    </View>
  ) : connected && workspaces.length === 0 ? (
    <View style={[styles.card, styles.empty]}>
      <Text style={styles.strong}>No workspaces yet</Text>
      <Text style={[styles.muted, { textAlign: "center" }]}>Start Claude Code, Codex, Antigravity or Pi in a folder, or open a terminal.</Text>
      {navigation ? <Button kind="primary" label="+ New" onPress={() => openNew(null)} styles={styles} /> : null}
    </View>
  ) : connected && sections.length === 0 ? (
    <View style={[styles.card, styles.empty]}>
      <Text style={styles.muted}>{search.trim() ? `Nothing matches “${search.trim()}”.` : "Nothing here right now."}</Text>
      <Button label="Show everything" onPress={clear} styles={styles} />
    </View>
  ) : null;

  return (
    <View style={styles.screen}>
      {activeSort.by === "activity" ? <ActivityBucketClock onTick={setActivityTick} /> : null}
      <FlatList
        style={styles.overviewList}
        contentContainerStyle={styles.overviewContent}
        data={sections}
        keyExtractor={sectionKey}
        renderItem={renderSection}
        ItemSeparatorComponent={SectionGap}
        ListHeaderComponent={header}
        ListEmptyComponent={emptyState}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={refreshAll}
            tintColor={theme.colors.foregroundMuted}
            colors={[theme.colors.accent]}
          />
        }
      />
      <PaneSheet
        item={sheetItem}
        onClose={closeSheet}
        skewMs={skew}
        companion={companion}
        remoteHosts={remoteHosts}
        compact={compact}
        stale={stale}
        staleReason={staleReason}
        theme={theme}
        styles={styles}
        navigation={navigation}
        onChanged={refresh}
      />
      <NewSheet
        open={sheet?.kind === "new"}
        initialWorkspaceId={sheet?.kind === "new" ? sheet.workspaceId : null}
        initialTarget={sheet?.kind === "new" ? (sheet.target ?? null) : null}
        workspaces={workspaceList}
        launchAgents={launchAgents}
        backends={data?.backends}
        defaultLaunchBackend={data?.defaultLaunchBackend}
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
        workspaces={workspaces}
        navigation={navigation}
        theme={theme}
        styles={styles}
      />
      <HooksSheet
        open={sheet?.kind === "hooks"}
        onClose={closeSheet}
        theme={theme}
        styles={styles}
      />
      <FilterSheet
        open={sheet?.kind === "filter"}
        hostFilter={activeHost}
        backendFilter={activeBackend}
        hosts={hosts}
        backends={backends}
        hostCounts={perHostCounts}
        backendCounts={perBackendCounts}
        unmatchedHosts={unmatchedHosts}
        onChangeHost={setHostFilter}
        onChangeBackend={setBackendFilter}
        onClearAll={() => {
          setHostFilter("all");
          setBackendFilter("all");
        }}
        onClose={closeSheet}
        theme={theme}
        styles={styles}
      />
      <SortSheet
        open={sheet?.kind === "sort"}
        sort={effectiveSort}
        onChange={setSort}
        onClose={closeSheet}
        theme={theme}
        styles={styles}
      />
    </View>
  );
}
