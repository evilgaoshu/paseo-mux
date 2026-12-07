import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { muxChatReadyRpc, muxOverviewRpc, type OverviewAgent } from "../../shared/rpc.js";
import { bindMuxChat, openMuxTerminal } from "../actions.js";
import { backendLabel, backendOf, OVERVIEW_QUERY_KEY, OVERVIEW_REFETCH_MS } from "../helpers.js";
import type { Navigation } from "./styles.js";

/** The overview, refetched every few seconds, plus a manual refresh whose spinner lasts until that fetch lands. */
export function useOverview() {
  const fetchOverview = useRpc(muxOverviewRpc);
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: OVERVIEW_QUERY_KEY, queryFn: () => fetchOverview({}), refetchInterval: OVERVIEW_REFETCH_MS });
  const [manual, setManual] = useState(false);
  useEffect(() => {
    if (!query.isFetching && manual) setManual(false);
  }, [query.isFetching, manual]);
  const refresh = useCallback(() => {
    setManual(true);
    void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
  }, [queryClient]);
  return { query, refresh, refreshing: manual };
}

/**
 * Opens an agent's Paseo chat. An agent with none gets a chat bound to the running process (nothing new is started),
 * which then opens.
 */
export function useOpenAgent(navigation: Navigation, onChanged: () => void) {
  const paseo = usePaseo();
  const ready = useRpc(muxChatReadyRpc);
  const link = useMutation({
    mutationFn: ({ agent, label }: { agent: OverviewAgent; label: string }) => bindMuxChat(paseo, ready, agent, label),
    onSuccess: (agentId) => {
      onChanged();
      navigation?.openAgent({ agentId });
    },
  });
  const { mutate, isPending } = link;
  const open = useCallback((agent: OverviewAgent, label: string) => {
    if (agent.paseoAgentId) navigation?.openAgent({ agentId: agent.paseoAgentId });
    else if (!isPending) mutate({ agent, label });
  }, [navigation, isPending, mutate]);
  return { link, open };
}

/** Opens a backend pane as a Paseo terminal (the backend's attach command, no shell) and goes there. */
export function useOpenTerminal(navigation: Navigation) {
  const paseo = usePaseo();
  return useMutation({
    mutationFn: ({ agent, label, workspaceId }: { agent: OverviewAgent; label: string; workspaceId?: string }) =>
      openMuxTerminal(paseo, { cwd: agent.cwd, attach: agent.attach, name: `${backendLabel(backendOf(agent))}: ${label}`, terminalId: agent.terminalId, workspaceId }),
    onSuccess: (workspaceId) => navigation?.openWorkspace({ workspaceId }),
  });
}

/**
 * The screen's one clock. It re-arms after each tick with `intervalMs` (fast while a cache countdown is close, else slow)
 * and stops while the app is in the background.
 */
export function useTick(intervalMs: number): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => { timer = setTimeout(() => { setTick((n) => n + 1); arm(); }, intervalMs); };
    const stop = () => { if (timer) clearTimeout(timer); timer = undefined; };
    if (AppState.currentState === "active" || AppState.currentState === undefined) arm();
    const subscription = AppState.addEventListener("change", (next) => {
      stop();
      if (next === "active") { setTick((n) => n + 1); arm(); }
    });
    return () => { stop(); subscription.remove(); };
  }, [intervalMs]);
  return tick;
}
