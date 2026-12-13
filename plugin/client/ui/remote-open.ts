import { useCallback } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import * as reactQuery from "@tanstack/react-query";
import { muxChatReadyRpc, type OverviewAgent } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import { recordOpenedRemoteChat } from "../cross-host-viewer.js";
import { cancelPendingTerminalFocus } from "../terminal-focus.js";
import { errorMessage, localTerminalIdOnRemote, remoteHostOf } from "../helpers.js";
import { rowActions, type RemoteHostTargetState, type RowActions } from "../helpers-row-actions.js";
import type { Navigation } from "./styles.js";
import { useMarkPaneSeen } from "./base-hooks.js";
import type { RemoteHostsState } from "./remote-hosts.js";
import { getPaseoClientFn } from "./remote-hosts-probe.js";

const { usePaseo, useRpc } = pluginClient;
const { useMutation, useQueryClient } = reactQuery;

/**
 * A cross-host bind can't reach the remote plugin's `mux.chat.ready` RPC (`getPaseoClient` only exposes Paseo's core
 * API), so the remote daemon flushes the replayed history after its own fallback delay (`BIND_HISTORY_FALLBACK_MS`,
 * 5s in server/session.ts) instead of at once. Expected: the chat opens first and its history arrives a few seconds later.
 */
const NOOP_READY = async () => undefined;

interface CrossHostBindPlan {
  readonly serverId: string;
  readonly localTerminalId: string;
  readonly localPaneId: string;
  readonly preVerifiedMuxProviders: boolean;
}

const MISSING_PROVIDER_CODES = new Set([
  "provider_not_found",
  "unknown_provider",
  "provider_unregistered",
  "unsupported_provider",
  "missing_provider",
]);

/**
 * Whether a failed cross-host bind means the target host has no such mux provider (paseo-mux missing or too old), as
 * opposed to an ordinary bind error. Structured error codes decide when present; otherwise only messages that name
 * the provider registry itself count. Words like "not installed" or "missing" are left out on purpose: they also appear
 * in harness errors ("The Pi input companion is not installed") that a reinstall of paseo-mux wouldn't fix.
 */
function isMissingMuxProviderError(error: unknown, preVerifiedMuxProviders: boolean): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const rawCode = (error as { code?: unknown }).code;
    if (typeof rawCode === "string") {
      const code = rawCode.trim().toLowerCase();
      if (MISSING_PROVIDER_CODES.has(code)) return true;
      if (!preVerifiedMuxProviders && code === "provider_unavailable") return true;
    }
  }
  const userMsg =
    typeof error === "object" &&
    error !== null &&
    "userMessage" in error &&
    typeof (error as { userMessage?: unknown }).userMessage === "string"
      ? (error as { userMessage: string }).userMessage
      : "";
  const text = `${errorMessage(error)} ${userMsg}`;
  if (/\bunknown provider\b/i.test(text) || /\bno such provider\b/i.test(text)) return true;
  // "Provider mux-pi not found", "provider 'mux-pi' is not registered": the provider id, then the registry verdict.
  if (/\bprovider\s+["'`]?mux-[\w-]+["'`]?\s+(?:was\s+|is\s+)?(?:not found|not registered|unregistered|does not exist)\b/i.test(text)) {
    return true;
  }
  if (!preVerifiedMuxProviders && /\bprovider\s+["'`]?mux-[\w-]+["'`]?\s+(?:is\s+)?(?:unavailable|not available)\b/i.test(text)) {
    return true;
  }
  return false;
}

function resolveCrossHostAction(
  agent: OverviewAgent,
  navigation: Navigation,
  remoteHosts: RemoteHostsState | null | undefined,
): { actions: RowActions; target: RemoteHostTargetState & { readonly serverId: string } } | null {
  if (!remoteHosts?.supported) return null;
  const machine = remoteHostOf(agent.terminalId);
  if (!machine) return null;
  const status = remoteHosts.byMachine.get(machine);
  if (status?.kind !== "ready") return null;
  const actions = rowActions(agent, {
    canNavigate: Boolean(navigation),
    remoteTarget: status.target,
    currentServerId: remoteHosts.currentServerId,
  });
  return { actions, target: status.target };
}

function resolveCrossHostBindPlan(
  agent: OverviewAgent,
  navigation: Navigation,
  remoteHosts: RemoteHostsState | null | undefined,
): CrossHostBindPlan | null {
  const resolved = resolveCrossHostAction(agent, navigation, remoteHosts);
  if (resolved?.actions.openAgent !== "bind" || !resolved.actions.serverId) return null;
  const localTerminalId = localTerminalIdOnRemote(agent.terminalId);
  if (!localTerminalId) return null;
  const localPaneId = localTerminalIdOnRemote(agent.paneId) ?? localTerminalId;
  return {
    serverId: resolved.actions.serverId,
    localTerminalId,
    localPaneId,
    preVerifiedMuxProviders: resolved.target.muxProviders !== undefined,
  };
}

type Toast = ReturnType<typeof useToast>;

/**
 * Prefix key of every `useOpenAgent` bind. The pane's terminal id lives in the mutation's variables, so any instance
 * (its row, its sheet, or the sheet reopened) can see an attach already in flight for the same pane.
 */
export const OPEN_AGENT_MUTATION_KEY = ["mux", "open-agent"] as const;

/** Toast after a cross-host attach: the remote daemon replays the history only after its fallback delay (see NOOP_READY). */
export const CROSS_HOST_HISTORY_HINT = "Chat attached on the other host. Its history can take a few seconds to appear.";

/** True when `variables` are those of an open-agent mutation for the pane `terminalId`. */
export function isOpenAgentVariablesFor(variables: unknown, terminalId: string): boolean {
  if (typeof variables !== "object" || variables === null) return false;
  const agent = (variables as { agent?: unknown }).agent;
  return typeof agent === "object" && agent !== null && (agent as { terminalId?: unknown }).terminalId === terminalId;
}

function openAgentMutationFilters(terminalId: string) {
  return {
    mutationKey: OPEN_AGENT_MUTATION_KEY,
    predicate: (mutation: { state: { variables?: unknown } }) => isOpenAgentVariablesFor(mutation.state.variables, terminalId),
  };
}

/** True while any `useOpenAgent` instance is attaching a chat to the pane `terminalId`. */
export function useOpenAgentInFlight(terminalId: string): boolean {
  // Read lazily: tests that mock `@tanstack/react-query` without `useIsMutating` still load this module.
  return reactQuery.useIsMutating(openAgentMutationFilters(terminalId)) > 0;
}

/** Opens a chat on another host; says so in a toast (and returns false) when the host shell declines the switch. */
function openRemoteAgentSafely(navigation: Navigation, agentId: string, serverId: string, toast: Toast): boolean {
  cancelPendingTerminalFocus();
  try {
    navigation?.openAgent({ agentId, serverId });
    return true;
  } catch (error) {
    toast.error(`Couldn't open the chat on the other host: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * Opens an agent's Paseo chat. An agent with none gets a chat bound to the running process (nothing new is started),
 * which then opens. For a remote `herdr-core` or `Rex` pane matched to an online mux-capable Paseo host, opens or
 * attaches the chat directly on that remote host (`serverId`) using its restored local ID (`hc:<addr>` / `rex:block:<uuid>`).
 */
export function useOpenAgent(
  navigation: Navigation,
  onChanged: () => void,
  remoteHosts?: RemoteHostsState | null,
) {
  const paseo = usePaseo();
  const ready = useRpc(muxChatReadyRpc);
  const markPaneSeen = useMarkPaneSeen();
  const queryClient = useQueryClient();
  const toast = useToast();
  const link = useMutation({
    mutationKey: OPEN_AGENT_MUTATION_KEY,
    mutationFn: async ({
      agent,
      label,
      crossHost,
    }: {
      agent: OverviewAgent;
      label: string;
      crossHost?: CrossHostBindPlan;
    }) => {
      const plan = crossHost ?? resolveCrossHostBindPlan(agent, navigation, remoteHosts);
      if (!plan) {
        return bindMuxChat(paseo, ready, agent, label);
      }
      const getClient = getPaseoClientFn();
      if (!getClient) {
        throw new Error("Cross-host Paseo client is unavailable");
      }
      const remoteClient = getClient(plan.serverId);
      try {
        return await bindMuxChat(
          remoteClient,
          NOOP_READY,
          { ...agent, terminalId: plan.localTerminalId, paneId: plan.localPaneId },
          label,
        );
      } catch (error) {
        if (isMissingMuxProviderError(error, plan.preVerifiedMuxProviders)) {
          remoteHosts?.markMissingPlugin(plan.serverId);
        }
        throw error;
      }
    },
    onSuccess: (agentId, { agent, crossHost }) => {
      const plan = crossHost ?? resolveCrossHostBindPlan(agent, navigation, remoteHosts);
      if (plan) {
        const harness = agent.provider?.startsWith("mux-") ? agent.provider.slice(4) : "";
        remoteHosts?.recordOptimisticBind(plan.serverId, plan.localTerminalId, agentId, harness, agent.sessionRef);
        remoteHosts?.refreshRemote(plan.serverId);
        recordOpenedRemoteChat(plan.serverId, agentId, agent.terminalId);
        // The "finished, unseen" state of a remote pane lives in this daemon (keyed by its remote terminal id).
        markPaneSeen({ terminalId: agent.terminalId });
        onChanged();
        if (openRemoteAgentSafely(navigation, agentId, plan.serverId, toast)) {
          toast.show(CROSS_HOST_HISTORY_HINT, { variant: "info" });
        }
        return;
      }
      markPaneSeen({ terminalId: agent.terminalId });
      onChanged();
      cancelPendingTerminalFocus();
      navigation?.openAgent({ agentId });
    },
    // Options-level, so it still shows if the row or sheet that started the attach unmounted meanwhile.
    onError: (error) => toast.error(`Couldn't open a chat: ${errorMessage(error)}`),
  });
  const { mutate, isPending } = link;
  const open = useCallback(
    (agent: OverviewAgent, label: string) => {
      // `isPending` lags a render behind a double tap and is per instance; the mutation cache is neither.
      const inFlight = () => isPending || queryClient.isMutating(openAgentMutationFilters(agent.terminalId)) > 0;
      const crossHost = resolveCrossHostAction(agent, navigation, remoteHosts);
      if (crossHost) {
        const { actions, target } = crossHost;
        if (actions.openAgent === "open") {
          if (actions.serverId && actions.remoteAgentId) {
            recordOpenedRemoteChat(actions.serverId, actions.remoteAgentId, agent.terminalId);
            markPaneSeen({ terminalId: agent.terminalId });
            openRemoteAgentSafely(navigation, actions.remoteAgentId, actions.serverId, toast);
            return;
          }
          if (agent.paseoAgentId) {
            markPaneSeen({ terminalId: agent.terminalId });
            cancelPendingTerminalFocus();
            navigation?.openAgent({ agentId: agent.paseoAgentId });
          }
          return;
        }
        if (actions.openAgent === "bind" && actions.serverId) {
          const localTerminalId = localTerminalIdOnRemote(agent.terminalId);
          if (!localTerminalId || inFlight()) return;
          const localPaneId = localTerminalIdOnRemote(agent.paneId) ?? localTerminalId;
          mutate({
            agent,
            label,
            crossHost: {
              serverId: actions.serverId,
              localTerminalId,
              localPaneId,
              preVerifiedMuxProviders: target.muxProviders !== undefined,
            },
          });
          return;
        }
        return;
      }
      if (agent.paseoAgentId) {
        markPaneSeen({ terminalId: agent.terminalId });
        cancelPendingTerminalFocus();
        navigation?.openAgent({ agentId: agent.paseoAgentId });
      } else if (!inFlight() && remoteHostOf(agent.terminalId) === null) {
        mutate({ agent, label });
      }
    },
    [navigation, remoteHosts, isPending, mutate, markPaneSeen, queryClient, toast],
  );
  return { link, open };
}
