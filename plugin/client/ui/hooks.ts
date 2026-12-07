import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { muxChatReadyRpc, muxFoldersSuggestRpc, muxOverviewRpc, muxCompanionRpc, type OverviewAgent } from "../../shared/rpc.js";
import { bindMuxChat, openMuxTerminal, type ResolveHome } from "../actions.js";
import { backendLabel, backendOf, errorMessage, OVERVIEW_QUERY_KEY, OVERVIEW_REFETCH_MS, type CompanionAction } from "../helpers.js";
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

/** Turns a `~` path into the daemon's absolute path (the client can't know the daemon's home). */
export function useResolveHome(): ResolveHome {
  const suggest = useRpc(muxFoldersSuggestRpc);
  return useCallback(async (path: string) => (await suggest({ query: path })).resolved, [suggest]);
}

/** Copies text and says so in a toast; when the clipboard is unavailable, tells the user to select the text. */
export function useCopyText() {
  const toast = useToast();
  return useCallback(async (text: string, done = "Copied") => {
    try {
      await copyText(text);
      toast.show(done, { variant: "success" });
    } catch {
      toast.error("Couldn't copy. Select the text instead.");
    }
  }, [toast]);
}

/** Opens a backend pane as a Paseo terminal (the backend's attach command, no shell) and goes there. */
export function useOpenTerminal(navigation: Navigation) {
  const paseo = usePaseo();
  const resolveHome = useResolveHome();
  return useMutation({
    mutationFn: ({ agent, label, workspaceId }: { agent: OverviewAgent; label: string; workspaceId?: string }) =>
      openMuxTerminal(paseo, { cwd: agent.cwd, attach: agent.attach, name: `${backendLabel(backendOf(agent))}: ${label}`, terminalId: agent.terminalId, workspaceId }, resolveHome),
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

export const PI_COMPANION_QUERY_KEY = ["mux", "pi-companion"] as const;

/**
 * Installs, updates or replaces the Pi input companion when the user presses the button; never otherwise. On success it
 * refreshes everything that shows the companion's state and says what to do next.
 */
export function useInstallCompanion() {
  const run = useRpc(muxCompanionRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (action: CompanionAction) => run({ action }),
    onSuccess: (status) => {
      void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: PI_COMPANION_QUERY_KEY });
      if (status.state === "current") toast.show("Companion installed. Run /reload in Pi agents, or restart them from ⋯.", { variant: "success" });
      else toast.error(`The companion is still ${status.state}${status.path ? ` at ${status.path}` : ""}.`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
}

