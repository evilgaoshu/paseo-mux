import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { BackendsHealth } from "../shared/rpc.js";
import { agentLabel, remoteHostOf, rowActions } from "./helpers.js";
import {
  focusedBannerState,
  parseOverviewParams,
  planNotificationFilterReconcile,
  type FocusedBannerModel,
  type PendingNotificationFilter,
} from "./notifications.js";
import {
  ACTION_JUMP_NEXT_BLOCKED,
  ACTION_REFRESH_OVERVIEW,
  consumeJumpNonce,
  lastJumpedBlockedTerminalId,
  OVERVIEW_ACTION_SCOPE,
  pickNextBlocked,
  recordJumpedBlockedTerminalId,
} from "./shortcuts.js";
import { viewedAgentIds, viewedTerminalIds } from "./viewed-agents.js";
import type { BackendFilter, FlatAgent, HostFilter, OverviewGroupBy, PaneFilter } from "./view.js";
import * as overviewHooks from "./ui/hooks.js";
import type { useRemoteHosts } from "./ui/hooks.js";
import { useRegisterToast } from "./ui/toast-hook.js";

export function optionalExport<M extends object, K extends keyof M>(mod: M, key: K): M[K] | undefined {
  return key in mod ? mod[key] : undefined;
}

export function useOptionalOpenAgent(
  navigation: PluginScreenProps["navigation"],
  onChanged: () => void,
  remoteHosts: ReturnType<typeof useRemoteHosts>,
) {
  const hook = optionalExport(overviewHooks, "useOpenAgent");
  return typeof hook === "function" ? hook(navigation, onChanged, remoteHosts) : null;
}

export function useOptionalOpenAgentInFlight(terminalId: string | null): boolean {
  const hook = optionalExport(overviewHooks, "useOpenAgentInFlight");
  const inFlight = typeof hook === "function" ? hook(terminalId ?? "") : false;
  return Boolean(terminalId) && inFlight;
}

export function useOptionalMarkPaneSeen() {
  const hook = optionalExport(overviewHooks, "useMarkPaneSeen");
  return typeof hook === "function" ? hook() : null;
}

export function useOptionalActionScope(name: string) {
  const hook = optionalExport(pluginClient, "useActionScope");
  return typeof hook === "function" ? hook(name) : undefined;
}

export function useOptionalActionHandler(
  action: string,
  handler: pluginClient.PluginActionHandler,
  options?: pluginClient.PluginActionHandlerOptions,
) {
  const hook = optionalExport(pluginClient, "useActionHandler");
  if (typeof hook === "function") hook(action, handler, options);
}

export function useOptionalTick(intervalMs: number | null): number {
  const hook = optionalExport(overviewHooks, "useTick");
  return typeof hook === "function" ? hook(intervalMs) : 0;
}

export interface UseOverviewFocusArgs {
  params: PluginScreenProps["params"];
  navigation: PluginScreenProps["navigation"];
  hasData: boolean;
  connected: boolean;
  hasError: boolean;
  backends: BackendsHealth | undefined;
  items: readonly FlatAgent[];
  blocked: readonly FlatAgent[];
  activeSortBy: OverviewGroupBy;
  idleExpanded: boolean;
  remoteHosts: ReturnType<typeof useRemoteHosts>;
  refresh: () => void;
  refreshAll: () => void;
  applyFilter: (next: PaneFilter) => void;
  setHostFilter: (next: HostFilter) => void;
  setBackendFilter: (next: BackendFilter) => void;
  setSearch: (next: string) => void;
  expandIdle: () => void;
}

export interface OverviewFocusState {
  setFilter: (next: PaneFilter) => void;
  dismissFocused: () => void;
  openBlockedItem: (target: FlatAgent) => void;
  showAllBlocked: () => void;
  openAgentHandle: ReturnType<typeof useOptionalOpenAgent>;
  focusedItem: FlatAgent | null;
  focusedOpenInFlight: boolean;
  focusedBanner: FocusedBannerModel | null;
  focusedRemoteStatus: ReturnType<ReturnType<typeof useRemoteHosts>["byMachine"]["get"]>;
  focusedActions: ReturnType<typeof rowActions> | null;
}

/**
 * Manages notification deep-link focus, focused-pane banner state, blocked-agent jump navigation, and overview action
 * shortcuts (`ACTION_REFRESH_OVERVIEW`, `ACTION_JUMP_NEXT_BLOCKED`).
 */
export function useOverviewFocus({
  params,
  navigation,
  hasData,
  connected,
  hasError,
  backends,
  items,
  blocked,
  activeSortBy,
  idleExpanded,
  remoteHosts,
  refresh,
  refreshAll,
  applyFilter,
  setHostFilter,
  setBackendFilter,
  setSearch,
  expandIdle,
}: UseOverviewFocusArgs): OverviewFocusState {
  const [focusedTerminalId, setFocusedTerminalId] = useState<string | null>(null);
  const [focusedOriginFilter, setFocusedOriginFilter] = useState<PaneFilter | null>(null);
  const pendingNotificationFilterRef = useRef<PendingNotificationFilter | null>(null);

  const setFilter = useCallback((next: PaneFilter) => {
    pendingNotificationFilterRef.current = null;
    applyFilter(next);
  }, [applyFilter]);

  const dismissFocused = useCallback(() => {
    pendingNotificationFilterRef.current = null;
    setFocusedTerminalId(null);
    setFocusedOriginFilter(null);
  }, []);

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
    if (!hasData || !connected || hasError) return;
    const plan = planNotificationFilterReconcile({
      pending,
      items,
      backends,
      sortBy: activeSortBy,
      idleExpanded,
    });
    pendingNotificationFilterRef.current = null;
    if (plan.nextFilter) {
      applyFilter(plan.nextFilter);
    }
    if (plan.expandIdle) {
      expandIdle();
    }
  }, [hasData, connected, hasError, items, backends, activeSortBy, idleExpanded, applyFilter, expandIdle]);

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
        hasError,
        backends,
      }),
    [focusedTerminalId, focusedItem, focusedOriginFilter, hasData, connected, hasError, backends],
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

  return {
    setFilter,
    dismissFocused,
    openBlockedItem,
    showAllBlocked,
    openAgentHandle,
    focusedItem,
    focusedOpenInFlight,
    focusedBanner,
    focusedRemoteStatus,
    focusedActions,
  };
}
