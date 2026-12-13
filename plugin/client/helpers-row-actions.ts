import {
  localTerminalIdOnRemote,
  matchRemoteHost,
  pickRemoteBoundChat,
  remoteHostOf,
  type RemoteBoundChats,
  type RemoteHostAliases,
  type RemoteHostSummary,
  type RemoteSessionRef,
} from "../shared/remote.js";
import type { BackendKind } from "../shared/rpc.js";
import { backendOf } from "./helpers-backend.js";

/** Pure helpers for per-row action availability and workspace agent-launch blocking. */

/**
 * Why the New sheet can't start an agent in `workspace`, or null when it can. A remote workspace's folder is on another
 * machine, and an agent started from here runs on this one; a workspace with no folder gives an agent nowhere to start.
 */
export function agentBlockedReason(
  workspace: { id?: string; backend?: BackendKind; cwd: string | null; remoteMachines: readonly string[] } | null,
): string | null {
  if (!workspace) return null;
  const isRex = backendOf({ backend: workspace.backend, workspaceId: workspace.id }) === "rex";
  const [machine, ...more] = workspace.remoteMachines;
  if (machine) {
    const where = more.length === 0 ? machine : "other machines";
    const fallback = isRex ? "Create a pane in Rex instead" : "Open a terminal here instead";
    return `This workspace runs on ${where}, and an agent started here would run on this machine. ${fallback}, or start the agent from ${more.length === 0 ? `${machine}'s` : "their"} own Paseo.`;
  }
  if (!workspace.cwd) {
    return isRex
      ? "This workspace has no folder, so an agent can't start in it. Pick a folder, or create a pane in Rex."
      : "This workspace has no folder, so an agent can't start in it. Pick a folder, or open a terminal.";
  }
  return null;
}

/** Mux capability and bound-chat index probed from an online remote Paseo host. */
export interface RemoteHostTargetState {
  /** Whether `paseo-mux` is installed on the target host. Derived from `muxProviders` when omitted. */
  readonly muxCapable?: boolean;
  /** Optional set or list of `mux-*` provider IDs registered on the target host (from `remoteMuxProviders`). */
  readonly muxProviders?: ReadonlySet<string> | readonly string[];
  /** `localTerminalId -> chats bound to it` on the target host, best first (from `remoteBoundIndex`). */
  readonly boundAgents?: RemoteBoundChats;
}

export interface RowActionsOptions {
  readonly canNavigate: boolean;
  /** Configured Paseo hosts (from `useHosts()`). */
  readonly hosts?: readonly RemoteHostSummary[];
  /** Current host's `serverId` (`props.host.id`), excluded from remote host matching. */
  readonly currentServerId?: string | null;
  /** Explicit remote machine -> Paseo `serverId` aliases (from `muxSettings`). */
  readonly remoteHostAliases?: RemoteHostAliases | null;
  /** Per-host mux capability and bound-chat lookup keyed by target `serverId`. */
  readonly remoteTargets?: ReadonlyMap<string, RemoteHostTargetState> | Readonly<Record<string, RemoteHostTargetState>>;
  /** Optional pre-resolved target host state for this row's remote machine. */
  readonly remoteTarget?: (RemoteHostTargetState & { readonly serverId: string }) | null;
  /** The row's remote machine matched a Paseo host that is still being probed (`loading`): its chat action isn't known yet. */
  readonly remoteLoading?: boolean;
}

/** What a pane's row offers. Pure so the tests can pin it: the row only renders these. */
export interface RowActions {
  /**
   * Open the pane's Paseo chat (or bind one); never offered for a pane with no agent.
   * For a remote `herdr-core` pane, offered when a chat is already bound or when `<machine>` matches an online,
   * mux-capable Paseo host (`serverId`).
   */
  openAgent: "open" | "bind" | null;
  /** Open the pane as a Paseo terminal. Agent panes call it "Open in terminal"; plain panes "Open existing terminal". */
  openTerminal: boolean;
  /** Restart the agent in place; never offered for a remote `herdr-core` pane (its process is on the other machine). */
  restart: boolean;
  /** Close the terminal pane via its backend (local or remote herdr-core / Rex). */
  closePane: boolean;
  /** Target Paseo host `serverId` when `openAgent` targets a matched remote `herdr-core` host; omitted otherwise. */
  serverId?: string;
  /** Bound Paseo chat `agentId` on `serverId` when `openAgent === "open"` targets a remote host (`null` when `"bind"`); omitted otherwise. */
  remoteAgentId?: string | null;
  /**
   * Set (only) while a remote `herdr-core` pane's target host is still being probed and no chat is known yet: the chat
   * action may appear once it loads, so the row waits rather than falling back to Open terminal.
   */
  remoteLoading?: true;
}

function lookupRemoteTargetState(
  remoteTargets: RowActionsOptions["remoteTargets"],
  serverId: string,
): RemoteHostTargetState | undefined {
  if (!remoteTargets) return undefined;
  if (remoteTargets instanceof Map || typeof (remoteTargets as ReadonlyMap<string, RemoteHostTargetState>).get === "function") {
    return (remoteTargets as ReadonlyMap<string, RemoteHostTargetState>).get(serverId);
  }
  const record = remoteTargets as Readonly<Record<string, RemoteHostTargetState>>;
  return Object.hasOwn(record, serverId) ? record[serverId] : undefined;
}

function hasMuxPluginOnTarget(state: RemoteHostTargetState | undefined): boolean {
  if (!state || state.muxCapable === false) return false;
  if (state.muxProviders !== undefined) {
    for (const provider of state.muxProviders) {
      if (typeof provider === "string" && provider.startsWith("mux-")) return true;
    }
    return false;
  }
  return state.muxCapable === true;
}

function targetSupportsProvider(state: RemoteHostTargetState, provider: string): boolean {
  if (!hasMuxPluginOnTarget(state)) return false;
  if (state.muxProviders === undefined) return true;
  if (!provider.startsWith("mux-")) return false;
  for (const candidate of state.muxProviders) {
    if (candidate === provider) return true;
  }
  return false;
}

export function rowActions(
  agent: {
    terminalId?: string;
    paneId?: string;
    plain: boolean;
    paseoAgentId: string | null;
    provider: string | null;
    cwd: string | null;
    attach: unknown;
    canRestart: boolean;
    /** Remote panes: the native session the pane runs, when the backend reported it. */
    sessionRef?: RemoteSessionRef | null;
  },
  opts: RowActionsOptions,
): RowActions {
  const { canNavigate } = opts;
  const machine = agent.terminalId ? remoteHostOf(agent.terminalId) : null;
  const remote = machine !== null;
  const hasCwd = Boolean(agent.cwd);
  const openTerminal = Boolean(canNavigate && agent.attach && (hasCwd || remote));
  const restart = remote ? false : agent.canRestart;
  const closePane = true;

  if (!canNavigate) {
    return { openAgent: null, openTerminal, restart, closePane };
  }

  if (remote && agent.terminalId && machine) {
    const prefix = agent.terminalId.startsWith("hc:") ? "hc:" : "rex:";
    const localTerminalId = localTerminalIdOnRemote(agent.terminalId);
    const paneIdValid =
      agent.paneId === undefined ||
      (!agent.paneId.startsWith("hc:") && !agent.paneId.startsWith("rex:") && remoteHostOf(agent.paneId) === null) ||
      (agent.paneId.startsWith(prefix) && remoteHostOf(agent.paneId) === machine && localTerminalIdOnRemote(agent.paneId) !== null);

    let resolvedTarget: (RemoteHostTargetState & { readonly serverId: string }) | null = null;
    if (opts.remoteTarget) {
      if (!opts.currentServerId || opts.remoteTarget.serverId !== opts.currentServerId) {
        resolvedTarget = opts.remoteTarget;
      }
    } else if (opts.hosts) {
      const host = matchRemoteHost(machine, opts.hosts, opts.currentServerId, opts.remoteHostAliases);
      if (host) {
        const state = lookupRemoteTargetState(opts.remoteTargets, host.serverId);
        if (state) resolvedTarget = { ...state, serverId: host.serverId };
      }
    }

    if (localTerminalId && paneIdValid && resolvedTarget && hasMuxPluginOnTarget(resolvedTarget)) {
      // Only a chat bound to the agent now in the pane counts (same harness, same session when both are known).
      const remoteAgentId = pickRemoteBoundChat(resolvedTarget.boundAgents?.get(localTerminalId), agent)?.agentId ?? null;
      if (remoteAgentId) {
        return {
          openAgent: "open",
          openTerminal,
          restart,
          closePane,
          serverId: resolvedTarget.serverId,
          remoteAgentId,
        };
      }
      if (agent.paseoAgentId) {
        return { openAgent: "open", openTerminal, restart, closePane };
      }
      if (!agent.plain && agent.provider && hasCwd && targetSupportsProvider(resolvedTarget, agent.provider)) {
        return {
          openAgent: "bind",
          openTerminal,
          restart,
          closePane,
          serverId: resolvedTarget.serverId,
          remoteAgentId: null,
        };
      }
      return { openAgent: null, openTerminal, restart, closePane };
    }

    // Still probing the target host: a chat may be bound there, so don't let a tap fall through to the terminal yet.
    if (localTerminalId && paneIdValid && !resolvedTarget && opts.remoteLoading && !agent.paseoAgentId) {
      return { openAgent: null, openTerminal, restart, closePane, remoteLoading: true };
    }
  }

  return {
    openAgent: agent.paseoAgentId ? "open" : !remote && !agent.plain && agent.provider && hasCwd ? "bind" : null,
    openTerminal,
    restart,
    closePane,
  };
}

/**
 * Which single action button compact view shows for a row, or null when none applies. `remoteLoading` is a wait state:
 * the row is disabled until the remote host's chats load, so a tap can't open the terminal in place of the chat.
 */
export type PrimaryRowAction = "openAgent" | "openTerminal" | "remoteLoading" | null;

/**
 * The one main button shown in compact view: open or bind the agent's chat first, else open the pane as a terminal.
 * While a remote pane's host is still loading, it waits (`remoteLoading`) instead of falling back to the terminal.
 * Restart, duplicate archiving and secondary buttons appear in expanded view.
 */
export function primaryRowAction(actions: RowActions): PrimaryRowAction {
  if (actions.openAgent) return "openAgent";
  if (actions.remoteLoading) return "remoteLoading";
  if (actions.openTerminal) return "openTerminal";
  return null;
}
