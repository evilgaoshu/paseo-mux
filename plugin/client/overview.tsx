import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { FlatList, Icon, Loading, TextInput } from "@getpaseo/plugin/client/ui";
import type { BackendsHealth, OverviewWorkspace } from "../shared/rpc.js";
import { agentLabel, availableLaunchAgents, backendLabel, backendOf, companionNotice, errorMessage, isLocalPiAgent, offersPiInputEnable, PASEO_MUX_INSTALL_COMMAND, remoteHostOf, rowActions, showCompanionBanner, statusFilterIconTone, usageGuardBanner } from "./helpers.js";
import {
  focusedBannerState,
  parseOverviewParams,
  planNotificationFilterReconcile,
  type PendingNotificationFilter,
} from "./notifications.js";
import { effectiveOverviewSort, getOverviewState, reconcileOverviewState, setOverviewState } from "./overview-state.js";
import {
  ACTION_JUMP_NEXT_BLOCKED,
  ACTION_REFRESH_OVERVIEW,
  consumeJumpNonce,
  lastJumpedBlockedTerminalId,
  OVERVIEW_ACTION_SCOPE,
  pickNextBlocked,
  recordJumpedBlockedTerminalId,
} from "./shortcuts.js";
import { TICK_FAST_MS, TICK_SLOW_MS } from "./time.js";
import { viewedAgentIds, viewedTerminalIds } from "./viewed-agents.js";
import {
  availableBackends,
  availableHosts,
  backendSummary,
  blockedAgents,
  chipCounts,
  DEFAULT_OVERVIEW_SORT,
  defaultOverviewSort,
  filterCountsOf,
  groupedSectionsOf,
  indexOverview,
  LOCAL_HOST,
  overviewGroupOption,
  PANE_FILTERS,
  parseTimestampMs,
  workspaceMachines,
  type BackendFilter,
  type FlatAgent,
  type HostFilter,
  type OverviewSort,
  type PaneFilter,
  type PaneSection,
  type SectionNewTarget,
} from "./view.js";
import { BackendsSheet } from "./ui/backends-sheet.js";
import { BlockedBannerRow, BlockedBannerSingleBody } from "./ui/blocked-banner.js";
import { FilterSheet } from "./ui/filter-sheet.js";
import * as overviewHooks from "./ui/hooks.js";
import { useCopyText, useInstallCompanion, useOverview, useRemoteHosts, type RemoteHostsState } from "./ui/hooks.js";
import { NewSheet } from "./ui/new-sheet.js";
import { EMPTY_SECTIONS, rawClockSkewMs, stabilizeSections, stabilizeSkewMs } from "./ui/overview-stability.js";
import { ClosePaneSheet, PaneSheet } from "./ui/pane-sheet.js";
import { Badge, Banner, Button, Chip, IconButton, SearchIcon, SortDirectionIcon, SortIcon, StatusIcon } from "./ui/primitives.js";
import { RemoteHostAliasSheet } from "./ui/remote-host-alias-picker.js";
import { SortSheet } from "./ui/sort-sheet.js";
import { SPACE, toneColor, useStyles, type Styles, type WebPressableState } from "./ui/styles.js";
import { useRegisterToast } from "./ui/toast-hook.js";
import { WorkspaceSection } from "./ui/workspace-section.js";

type Sheet =
  | { kind: "pane"; item: FlatAgent }
  | { kind: "close"; item: FlatAgent }
  | { kind: "new"; workspaceId: string | null; target?: SectionNewTarget | null }
  | { kind: "backends" }
  | { kind: "filter" }
  | { kind: "sort" }
  | { kind: "map-host"; machine: string };

const NO_WORKSPACES: readonly OverviewWorkspace[] = [];

function optionalExport<M extends object, K extends keyof M>(mod: M, key: K): M[K] | undefined {
  return key in mod ? mod[key] : undefined;
}

function useOptionalOpenAgent(
  navigation: PluginScreenProps["navigation"],
  onChanged: () => void,
  remoteHosts: ReturnType<typeof useRemoteHosts>,
) {
  const hook = optionalExport(overviewHooks, "useOpenAgent");
  return typeof hook === "function" ? hook(navigation, onChanged, remoteHosts) : null;
}

function useOptionalOpenAgentInFlight(terminalId: string | null): boolean {
  const hook = optionalExport(overviewHooks, "useOpenAgentInFlight");
  const inFlight = typeof hook === "function" ? hook(terminalId ?? "") : false;
  return Boolean(terminalId) && inFlight;
}

function useOptionalMarkPaneSeen() {
  const hook = optionalExport(overviewHooks, "useMarkPaneSeen");
  return typeof hook === "function" ? hook() : null;
}

function useOptionalActionScope(name: string) {
  const hook = optionalExport(pluginClient, "useActionScope");
  return typeof hook === "function" ? hook(name) : undefined;
}

function useOptionalActionHandler(
  action: string,
  handler: pluginClient.PluginActionHandler,
  options?: pluginClient.PluginActionHandlerOptions,
) {
  const hook = optionalExport(pluginClient, "useActionHandler");
  if (typeof hook === "function") hook(action, handler, options);
}

function useOptionalTick(intervalMs: number | null): number {
  const hook = optionalExport(overviewHooks, "useTick");
  return typeof hook === "function" ? hook(intervalMs) : 0;
}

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
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Backends: ${status.text}`}
      onPress={onOpenBackends}
      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.backendsLink,
        { maxWidth: "100%" as const },
        hovered && styles.hovered,
        focused && styles.focused,
        pressed && styles.pressed,
      ]}
    >
      <Badge label={status.text} tone={status.tone} dot styles={styles} />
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

interface RemoteHostBannerItem {
  readonly machine: string;
  readonly count: number;
  readonly tone: "warning" | "muted";
  readonly title: string;
  readonly text: string;
  readonly showCopySetup: boolean;
  readonly canMapHost?: boolean;
}

/** Converge duplicate per-section setup footnotes into at most one host-level Banner per unresolved remote machine. */
function remoteHostBannerItems(
  sections: readonly PaneSection[],
  remoteHosts: RemoteHostsState,
): RemoteHostBannerItem[] {
  const countsByMachine = new Map<string, number>();
  for (const section of sections) {
    const legacyBackend = backendOf({ backend: section.workspace.backend, workspaceId: section.workspace.id });
    const sectionBackends = section.backends ?? (legacyBackend ? [legacyBackend] : []);
    if (!sectionBackends.some((backend) => backend === "herdr-core" || backend === "rex")) continue;
    let countedItem = false;
    for (const item of section.items) {
      const machine = remoteHostOf(item.agent.terminalId);
      if (!machine) continue;
      countsByMachine.set(machine, (countsByMachine.get(machine) ?? 0) + 1);
      countedItem = true;
    }
    if (!countedItem) {
      for (const machine of section.remoteMachines) {
        if (!countsByMachine.has(machine)) countsByMachine.set(machine, 0);
      }
    }
  }
  const out: RemoteHostBannerItem[] = [];
  for (const machine of [...countsByMachine.keys()].sort((a, b) => a.localeCompare(b))) {
    const count = countsByMachine.get(machine) ?? 0;
    const paneSuffix = count > 0 ? ` (${count} ${count === 1 ? "pane" : "panes"})` : "";
    if (!remoteHosts.supported) {
      out.push({
        machine,
        count,
        tone: "warning",
        title: count > 0 ? `${machine} · ${count} unmatched ${count === 1 ? "pane" : "panes"}` : `${machine} · remote host`,
        text: "Set up Paseo and paseo-mux on this machine to attach chats.",
        showCopySetup: true,
      });
      continue;
    }
    const status = remoteHosts.byMachine.get(machine);
    if (!status || status.kind === "ready" || status.kind === "loading") continue;
    switch (status.kind) {
      case "unmatched":
        out.push({
          machine,
          count,
          tone: "warning",
          title: count > 0 ? `${machine} · ${count} unmatched ${count === 1 ? "pane" : "panes"}` : `${machine} · unmatched host`,
          text: "Set up Paseo and paseo-mux on this machine to attach chats.",
          showCopySetup: true,
          canMapHost: true,
        });
        break;
      case "missing-plugin":
        out.push({
          machine,
          count,
          tone: "warning",
          title: `${machine} · install paseo-mux${paneSuffix}`,
          text: `Paseo is connected (${status.hostLabel}), but the paseo-mux plugin is not installed there.`,
          showCopySetup: true,
        });
        break;
      case "offline":
        out.push({
          machine,
          count,
          tone: "muted",
          title: `${status.hostLabel} is offline in Paseo${paneSuffix}`,
          text: `Connect ${status.hostLabel} in Paseo to attach or open chats for panes on ${machine}.`,
          showCopySetup: false,
        });
        break;
      case "ambiguous":
        out.push({
          machine,
          count,
          tone: "warning",
          title: `Multiple Paseo hosts match ${machine}${paneSuffix}`,
          text: "Keep a single matching Paseo host so Mux knows where to attach chats.",
          showCopySetup: false,
          canMapHost: true,
        });
        break;
      case "query-error":
        out.push({
          machine,
          count,
          tone: "warning",
          title: `Couldn't load chats from ${status.hostLabel}${paneSuffix}`,
          text: status.error,
          showCopySetup: false,
        });
        break;
      case "no-backend":
        out.push({
          machine,
          count,
          tone: "warning",
          title: `paseo-mux on ${status.hostLabel} has no terminal backend${paneSuffix}`,
          text: "Enable or start a terminal backend on the remote host to attach chats.",
          showCopySetup: false,
        });
        break;
    }
  }
  return out;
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
  const [focusedTerminalId, setFocusedTerminalId] = useState<string | null>(null);
  const [focusedOriginFilter, setFocusedOriginFilter] = useState<PaneFilter | null>(null);
  const pendingNotificationFilterRef = useRef<PendingNotificationFilter | null>(null);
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
  const setFilter = useCallback((next: PaneFilter) => {
    pendingNotificationFilterRef.current = null;
    applyFilter(next);
  }, [applyFilter]);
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
  const openClosePane = useCallback((item: FlatAgent) => setSheet({ kind: "close", item }), []);
  const openNew = useCallback((workspaceId: string | null, target?: SectionNewTarget | null) => {
    setSheet({ kind: "new", workspaceId, target: target ?? null });
  }, []);
  const openSort = useCallback(() => setSheet({ kind: "sort" }), []);
  const openFilter = useCallback(() => setSheet({ kind: "filter" }), []);
  const openBackends = useCallback(() => setSheet({ kind: "backends" }), []);
  const openMapHost = useCallback((machine: string) => setSheet({ kind: "map-host", machine }), []);
  const copyText = useCopyText();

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
  const remoteBanners = useMemo(
    () => remoteHostBannerItems(sections, remoteHosts),
    [sections, remoteHosts],
  );
  const activeSortOption = overviewGroupOption(activeSort.by);
  const activeSortDirectionLabel = activeSort.dir === "asc" ? activeSortOption.ascLabel : activeSortOption.descLabel;
  const defaultSort = defaultOverviewSort(compact);
  const isCustomSort = activeSort.by !== defaultSort.by || activeSort.dir !== defaultSort.dir;
  const sortIconColor = compact && isCustomSort ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
  const activeFilterCount = (activeHost !== "all" ? 1 : 0) + (activeBackend !== "all" ? 1 : 0);
  const filterIconColor = activeFilterCount > 0 ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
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
  const closeSheetItem = sheet?.kind === "close" ? items.find((item) => item.agent.terminalId === sheet.item.agent.terminalId) ?? sheet.item : null;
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
  const usageNotice = data ? usageGuardBanner(data.paseoUsageGuard) : null;
  const visibleFilters = PANE_FILTERS.filter(({ id }) => id === "all" || id === filter || counts[id] > 0);
  const dismissFocused = useCallback(() => {
    pendingNotificationFilterRef.current = null;
    setFocusedTerminalId(null);
    setFocusedOriginFilter(null);
  }, []);
  const clear = useCallback(() => {
    pendingNotificationFilterRef.current = null;
    applyFilter("all");
    setHostFilter("all");
    setBackendFilter("all");
    setSearch("");
    setFocusedTerminalId(null);
    setFocusedOriginFilter(null);
  }, [applyFilter, setHostFilter, setBackendFilter, setSearch]);
  const clearSearch = useCallback(() => setSearch(""), [setSearch]);
  const handleSearchFocus = useCallback(() => setSearchFocused(true), []);
  const handleSearchBlur = useCallback(() => setSearchFocused(false), []);

  // Guard optional 0.20+ hooks so older hosts and lightweight unit-test mocks stay compatible.
  const toast = useRegisterToast();
  const openAgentHandle = useOptionalOpenAgent(navigation, refresh, remoteHosts);
  const markPaneSeen = useOptionalMarkPaneSeen();

  const openBlockedItem = useCallback((target: FlatAgent) => {
    recordJumpedBlockedTerminalId(target.agent.terminalId);
    const remoteMachine = remoteHostOf(target.agent.terminalId);
    const remoteStatus = remoteMachine ? remoteHosts.byMachine.get(remoteMachine) : undefined;
    const actions = rowActions(target.agent, {
      canNavigate: Boolean(navigation),
      remoteTarget: remoteStatus?.kind === "ready" ? remoteStatus.target : null,
      remoteLoading: remoteStatus?.kind === "loading",
      currentServerId: remoteHosts.currentServerId,
    });
    if (actions.openAgent && navigation && openAgentHandle) {
      openAgentHandle.open(target.agent, agentLabel(target.agent));
      return;
    }
    pendingNotificationFilterRef.current = null;
    applyFilter("blocked");
    setHostFilter("all");
    setBackendFilter("all");
    setSearch("");
    setFocusedTerminalId(target.agent.terminalId);
    setFocusedOriginFilter("blocked");
  }, [remoteHosts, navigation, openAgentHandle, applyFilter, setHostFilter, setBackendFilter, setSearch]);

  const handleJumpNextBlocked = useCallback(() => {
    if (blocked.length === 0) {
      toast?.show("No blocked Mux panes", { variant: "info" });
      return;
    }
    const target = pickNextBlocked(
      blocked,
      lastJumpedBlockedTerminalId(),
      viewedAgentIds(),
      viewedTerminalIds(),
    );
    if (!target) return;
    openBlockedItem(target);
  }, [blocked, toast, openBlockedItem]);

  const showAllBlocked = useCallback(() => {
    setFilter("blocked");
    setHostFilter("all");
    setBackendFilter("all");
    setSearch("");
  }, [setFilter, setHostFilter, setBackendFilter, setSearch]);

  const actionScope = useOptionalActionScope(OVERVIEW_ACTION_SCOPE);
  const actionHandlerOptions = actionScope !== undefined ? { scope: actionScope } : undefined;
  useOptionalActionHandler(ACTION_REFRESH_OVERVIEW, () => {
    refreshAll();
  }, actionHandlerOptions);
  useOptionalActionHandler(ACTION_JUMP_NEXT_BLOCKED, handleJumpNextBlocked, actionHandlerOptions);

  const reconcilePendingNotificationFilter = useCallback(() => {
    const pending = pendingNotificationFilterRef.current;
    if (!pending) return;
    if (!hasData || !connected || query.error) return;
    const plan = planNotificationFilterReconcile({
      pending,
      items,
      backends: data?.backends,
      sortBy: activeSort.by,
      idleExpanded,
    });
    pendingNotificationFilterRef.current = null;
    if (plan.nextFilter) {
      applyFilter(plan.nextFilter);
    }
    if (plan.expandIdle) {
      expandIdle();
    }
  }, [hasData, connected, query.error, items, data?.backends, activeSort.by, idleExpanded, applyFilter, expandIdle]);

  const appliedParamsKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const parsed = parseOverviewParams(params);
    if (!parsed.filter && !parsed.focus && !parsed.openAgentId && !parsed.jump) {
      appliedParamsKeyRef.current = null;
      return;
    }
    const paramsKey = JSON.stringify([parsed.filter ?? "", parsed.focus ?? "", parsed.openAgentId ?? "", parsed.jump ?? ""]);
    if (appliedParamsKeyRef.current === paramsKey) return;
    appliedParamsKeyRef.current = paramsKey;

    if (parsed.filter) {
      applyFilter(parsed.filter);
    }
    if (parsed.focus) {
      setHostFilter("all");
      setBackendFilter("all");
      setSearch("");
      setFocusedTerminalId(parsed.focus);
      setFocusedOriginFilter(parsed.filter ?? null);
      pendingNotificationFilterRef.current = parsed.filter
        ? { terminalId: parsed.focus, filter: parsed.filter }
        : null;
      if (parsed.filter) {
        reconcilePendingNotificationFilter();
      }
    } else if (parsed.filter) {
      pendingNotificationFilterRef.current = null;
    }
    if (parsed.openAgentId && parsed.jump && navigation && consumeJumpNonce(parsed.jump)) {
      if (parsed.focus && markPaneSeen) {
        markPaneSeen({ terminalId: parsed.focus });
      }
      try {
        navigation.openAgent({ agentId: parsed.openAgentId });
      } catch {
        // Leave the overview focused on the pane if direct navigation fails.
      }
    }
  }, [params, navigation, markPaneSeen, applyFilter, setHostFilter, setBackendFilter, setSearch, reconcilePendingNotificationFilter]);

  useEffect(() => {
    reconcilePendingNotificationFilter();
  }, [reconcilePendingNotificationFilter]);

  const focusedItem = useMemo(
    () => (focusedTerminalId ? items.find((item) => item.agent.terminalId === focusedTerminalId) ?? null : null),
    [focusedTerminalId, items],
  );
  const focusedOpenInFlight = useOptionalOpenAgentInFlight(focusedItem?.agent.terminalId ?? null);
  const focusedBanner = useMemo(
    () =>
      focusedBannerState({
        focusedTerminalId,
        focusedItem,
        originFilter: focusedOriginFilter,
        hasData,
        connected,
        hasError: Boolean(query.error),
        backends: data?.backends,
      }),
    [focusedTerminalId, focusedItem, focusedOriginFilter, hasData, connected, query.error, data?.backends],
  );
  const focusedRemoteMachine = focusedItem ? remoteHostOf(focusedItem.agent.terminalId) : null;
  const focusedRemoteStatus = focusedRemoteMachine ? remoteHosts.byMachine.get(focusedRemoteMachine) : undefined;
  const focusedActions = useMemo(
    () =>
      focusedItem
        ? rowActions(focusedItem.agent, {
            canNavigate: Boolean(navigation),
            remoteTarget: focusedRemoteStatus?.kind === "ready" ? focusedRemoteStatus.target : null,
            remoteLoading: focusedRemoteStatus?.kind === "loading",
            currentServerId: remoteHosts.currentServerId,
          })
        : null,
    [focusedItem, navigation, focusedRemoteStatus, remoteHosts.currentServerId],
  );
  const Shortcut = optionalExport(PaseoUi, "Shortcut");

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
          stale={stale}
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
          onClosePane={openClosePane}
          onNew={openNew}
          onMapHost={openMapHost}
        />
      );
    },
    [canCollapseIdle, activeSort.by, idleCollapsed, toggleIdleExpanded, skew, multiHost, multiBackend, canEnablePiInput, stale, remoteHosts, compact, theme, styles, navigation, refresh, openPane, openClosePane, openNew, openMapHost],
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
        <IconButton icon={refreshing ? "LoaderCircle" : "RefreshCw"} label={refreshing ? "Refreshing" : "Refresh"} disabled={refreshing} onPress={refreshAll} styles={styles} />
        {!compact && Shortcut ? <Shortcut action={ACTION_REFRESH_OVERVIEW} /> : null}
        {navigation && connected ? <Button kind="primary" label="+ New" onPress={() => openNew(null)} styles={styles} /> : null}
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
      {usageNotice ? <Banner tone="warning" styles={styles} theme={theme}>{usageNotice}</Banner> : null}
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

      {connected && items.length > 0 ? (
        <View style={styles.stack}>
          <View style={styles.searchRow}>
            <View style={[styles.searchBox, styles.grow, searchFocused && styles.searchBoxFocused]}>
              <View style={styles.searchIcon} accessibilityElementsHidden importantForAccessibility="no">
                <SearchIcon color={searchFocused ? theme.colors.foreground : theme.colors.foregroundMuted} size={14} />
              </View>
              <TextInput
                accessibilityLabel="Search panes"
                placeholder="Search agents, terminals, hosts, folders"
                placeholderTextColor={theme.colors.foregroundMuted}
                value={search}
                onChangeText={setSearch}
                onFocus={handleSearchFocus}
                onBlur={handleSearchBlur}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                clearButtonMode="never"
                style={styles.search}
              />
              {search.length > 0 ? (
                <IconButton icon="X" label="Clear search" onPress={clearSearch} styles={styles} />
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={activeFilterCount > 0 ? `Filter panes (${activeFilterCount} active)` : "Filter panes"}
              accessibilityHint="Opens Host and Backend filters"
              onPress={openFilter}
              style={({ pressed, hovered, focused }: WebPressableState) => [
                styles.sortTrigger,
                activeFilterCount > 0 && styles.filterTriggerActive,
                hovered && styles.controlHovered,
                focused && styles.focused,
                pressed && styles.pressed,
              ]}
            >
              <View accessibilityElementsHidden importantForAccessibility="no">
                <Icon name="SlidersHorizontal" size={14} color={filterIconColor} />
              </View>
              {compact ? (
                activeFilterCount > 0 ? (
                  <Text style={styles.filterTriggerTextActive} numberOfLines={1}>{activeFilterCount}</Text>
                ) : null
              ) : (
                <Text
                  style={activeFilterCount > 0 ? styles.filterTriggerTextActive : styles.sortTriggerText}
                  numberOfLines={1}
                >
                  {activeFilterCount > 0 ? `Filter · ${activeFilterCount}` : "Filter"}
                </Text>
              )}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Sort and group: ${activeSortOption.label}, ${activeSortDirectionLabel}`}
              accessibilityHint="Opens grouping and sort options"
              onPress={openSort}
              style={({ pressed, hovered, focused }: WebPressableState) => [
                styles.sortTrigger,
                hovered && styles.controlHovered,
                focused && styles.focused,
                pressed && styles.pressed,
              ]}
            >
              <View accessibilityElementsHidden importantForAccessibility="no">
                <SortIcon color={sortIconColor} size={14} />
              </View>
              {compact ? null : <Text style={styles.sortTriggerText} numberOfLines={1}>{activeSortOption.label}</Text>}
              <View style={styles.sortTriggerDir} accessibilityElementsHidden importantForAccessibility="no">
                <SortDirectionIcon dir={activeSort.dir} color={sortIconColor} size={12} />
              </View>
            </Pressable>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRowSingle}
          >
            <View style={styles.filterRowSingle} accessibilityRole="tablist" accessibilityLabel="Status">
              {visibleFilters.map(({ id, label }) => {
                const selected = filter === id;
                const iconTone = statusFilterIconTone(id);
                const iconColor = selected
                  ? toneColor(theme, "accent")
                  : iconTone && iconTone !== "muted"
                    ? toneColor(theme, iconTone)
                    : theme.colors.foregroundMuted;
                return (
                  <Chip
                    key={id}
                    label={label}
                    count={counts[id]}
                    selected={selected}
                    tone={id === "blocked" ? "warning" : id === "finished" ? "success" : undefined}
                    icon={id === "all" ? undefined : <StatusIcon filter={id} color={iconColor} size={12} />}
                    onPress={() => setFilter(id)}
                    accessibilityRole="tab"
                    styles={styles}
                    theme={theme}
                  />
                );
              })}
            </View>
            {!compact && activeHost !== "all" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Clear host filter: ${activeHost}`}
                onPress={() => setHostFilter("all")}
                style={({ pressed, hovered, focused }: WebPressableState) => [
                  styles.chipOn,
                  hovered && styles.hovered,
                  focused && styles.focused,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.chipTextOn} numberOfLines={1}>{`Host: ${activeHost}`}</Text>
                <View accessibilityElementsHidden importantForAccessibility="no">
                  <Icon name="X" size={12} color={toneColor(theme, "accent")} />
                </View>
              </Pressable>
            ) : null}
            {!compact && activeBackend !== "all" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Clear backend filter: ${backendLabel(activeBackend)}`}
                onPress={() => setBackendFilter("all")}
                style={({ pressed, hovered, focused }: WebPressableState) => [
                  styles.chipOn,
                  hovered && styles.hovered,
                  focused && styles.focused,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.chipTextOn} numberOfLines={1}>{`Backend: ${backendLabel(activeBackend)}`}</Text>
                <View accessibilityElementsHidden importantForAccessibility="no">
                  <Icon name="X" size={12} color={toneColor(theme, "accent")} />
                </View>
              </Pressable>
            ) : null}
          </ScrollView>
          {compact && activeFilterCount > 0 ? (
            <View style={styles.wrap}>
              {activeHost !== "all" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Clear host filter: ${activeHost}`}
                  onPress={() => setHostFilter("all")}
                  style={({ pressed, hovered, focused }: WebPressableState) => [
                    styles.chipOn,
                    hovered && styles.hovered,
                    focused && styles.focused,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.chipTextOn} numberOfLines={1}>{`Host: ${activeHost}`}</Text>
                  <View accessibilityElementsHidden importantForAccessibility="no">
                    <Icon name="X" size={12} color={toneColor(theme, "accent")} />
                  </View>
                </Pressable>
              ) : null}
              {activeBackend !== "all" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Clear backend filter: ${backendLabel(activeBackend)}`}
                  onPress={() => setBackendFilter("all")}
                  style={({ pressed, hovered, focused }: WebPressableState) => [
                    styles.chipOn,
                    hovered && styles.hovered,
                    focused && styles.focused,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.chipTextOn} numberOfLines={1}>{`Backend: ${backendLabel(activeBackend)}`}</Text>
                  <View accessibilityElementsHidden importantForAccessibility="no">
                    <Icon name="X" size={12} color={toneColor(theme, "accent")} />
                  </View>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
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

  const footer = remoteBanners.length > 0 ? (
    <View style={[styles.stack, { marginTop: sections.length > 0 ? SPACE.lg : 0 }]}>
      {remoteBanners.map((banner) => (
        <Banner
          key={banner.machine}
          tone={banner.tone}
          title={banner.title}
          styles={styles}
          theme={theme}
          action={
            banner.canMapHost || banner.showCopySetup ? (
              <View style={styles.wrap}>
                {banner.canMapHost ? (
                  <Button
                    kind="secondary"
                    label="Map to Paseo host"
                    accessibilityLabel={`Map ${banner.machine} to Paseo host`}
                    onPress={() => openMapHost(banner.machine)}
                    styles={styles}
                  />
                ) : null}
                {banner.showCopySetup ? (
                  <Button
                    kind="secondary"
                    label="Copy setup command"
                    accessibilityLabel={`Copy setup command for ${banner.machine}`}
                    onPress={() => void copyText(PASEO_MUX_INSTALL_COMMAND)}
                    styles={styles}
                  />
                ) : null}
              </View>
            ) : undefined
          }
        >
          {banner.text}
        </Banner>
      ))}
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
        ListFooterComponent={footer}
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
        stale={stale}
        staleReason={staleReason}
        theme={theme}
        styles={styles}
        navigation={navigation}
        onChanged={refresh}
      />
      <ClosePaneSheet
        item={closeSheetItem}
        onClose={closeSheet}
        stale={stale}
        staleReason={staleReason}
        styles={styles}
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
      <RemoteHostAliasSheet
        machine={sheet?.kind === "map-host" ? sheet.machine : null}
        remoteHosts={remoteHosts}
        onClose={closeSheet}
        theme={theme}
        styles={styles}
      />
    </View>
  );
}
