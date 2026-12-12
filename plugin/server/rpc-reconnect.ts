import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxChatReadyRpc, muxChatReconnectRpc } from "../shared/rpc.js";
import { listPaneTargets } from "./backend/targets.js";
import type { AgentInfo } from "./backend/protocol.js";
import type { ActiveBackend } from "./rpc-backend.js";
import { liveChat, muxChats, paneProcesses, reconcileChats } from "./rpc-chats.js";
import type { ManagementContext, ManagementDeps, PaseoApi } from "./rpc-context.js";

/** Reloads bound Paseo chats so they reattach to their live panes, with a per-chat cooldown. */
export interface Reconnector {
  /** Forgets cooldowns that elapsed, and (when given) those of chats no longer listed. */
  prune(liveChatIds?: ReadonlySet<string>): void;
  shouldSkip(id: string, options?: { force?: boolean }): boolean;
  candidates(
    paseo: PaseoApi,
    candidateIds: readonly string[],
    initialSkipped?: readonly string[],
    options?: { force?: boolean },
  ): Promise<{ reconnected: string[]; skipped: string[] }>;
  /** Forgets every cooldown (plugin shutdown). */
  clear(): void;
}

export function createReconnector({ deps, now, isStopped }: { deps: ManagementDeps; now: () => number; isStopped: () => boolean }): Reconnector {
  const reconnectCooldownMs = deps.reconnectCooldownMs ?? 20_000;
  const reconnectInFlight = new Set<string>();
  const reconnectLastAttempt = deps.reconnectLastAttempt ?? new Map<string, number>();
  const pruneReconnectAttempts = (liveChatIds?: ReadonlySet<string>): void => {
    const currentNow = now();
    for (const [id, attemptedAt] of reconnectLastAttempt) {
      if (reconnectInFlight.has(id)) continue;
      if (currentNow - attemptedAt >= reconnectCooldownMs || (liveChatIds !== undefined && !liveChatIds.has(id))) {
        reconnectLastAttempt.delete(id);
      }
    }
  };

  const reloadPaseoAgent = async (paseo: PaseoApi, agentId: string): Promise<boolean> => {
    if (typeof paseo.agents?.ref !== "function") return false;
    const ref = paseo.agents.ref(agentId) as unknown as { reload?: () => Promise<unknown> };
    if (typeof ref?.reload !== "function") return false;
    await ref.reload();
    return true;
  };

  const shouldSkipReconnect = (id: string, options: { force?: boolean } = {}): boolean => {
    const sessions = deps.openSessions?.byAgentId(id) ?? [];
    // Frozen (`outcome === "readonly"`) sessions remain in `openSessions` until closed/reloaded.
    // Manual `force: true` reconnects may retry a frozen session, while non-forced background
    // auto-reconnect only wakes chats with no open session (preventing a 20s reload spin on
    // persistently frozen chats).
    const hasActiveSession = sessions.some((session) => session.state?.outcome !== "readonly");
    const hasOpenReadonly = !options.force && sessions.length > 0;
    if (isStopped() || hasActiveSession || hasOpenReadonly || reconnectInFlight.has(id)) return true;
    const last = reconnectLastAttempt.get(id);
    return !options.force && last !== undefined && now() - last < reconnectCooldownMs;
  };

  const reconnectCandidates = async (
    paseo: PaseoApi,
    candidateIds: readonly string[],
    initialSkipped: readonly string[] = [],
    options: { force?: boolean } = {},
  ): Promise<{ reconnected: string[]; skipped: string[] }> => {
    pruneReconnectAttempts();
    const reconnected: string[] = [];
    const skipped: string[] = [...initialSkipped];
    for (const id of candidateIds) {
      if (shouldSkipReconnect(id, options)) {
        skipped.push(id);
        continue;
      }
      reconnectInFlight.add(id);
      reconnectLastAttempt.set(id, now());
      try {
        const ok = await reloadPaseoAgent(paseo, id);
        if (ok) reconnected.push(id);
        else skipped.push(id);
      } catch {
        skipped.push(id);
      } finally {
        reconnectInFlight.delete(id);
      }
    }
    return { reconnected, skipped };
  };

  return {
    prune: pruneReconnectAttempts,
    shouldSkip: shouldSkipReconnect,
    candidates: reconnectCandidates,
    clear: () => reconnectLastAttempt.clear(),
  };
}

export function registerChatReadyRpc(server: Pick<PluginServerContext, "handle">, { deps }: ManagementContext): void {
  server.handle(muxChatReadyRpc, async ({ terminalId }) => {
    return { flushed: deps.boundSessions?.flushHistory(terminalId) ?? 0 };
  });
}

export function registerChatReconnectRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, resolver, reconnects } = ctx;
  server.handle(muxChatReconnectRpc, async ({ agentId, force }, { paseo }) => {
    if (agentId) {
      reconnects.prune();
      if (reconnects.shouldSkip(agentId, { force })) {
        return { reconnected: [], skipped: [agentId] };
      }
    }
    const { backendMode } = await deps.readSettings();
    let active: ActiveBackend;
    try {
      // Reconnect must never spawn the backend on its own.
      active = await ctx.backend.resolve(backendMode);
    } catch {
      return { reconnected: [], skipped: agentId ? [agentId] : [] };
    }
    const [agents, chats] = await Promise.all([
      listPaneTargets(active.req, { includePlain: true }),
      muxChats(paseo, deps.harnesses),
    ]);
    reconnects.prune(new Set(chats.map((chat) => chat.agentId)));
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const processes = await paneProcesses(chats, live, resolver, active.req);
    const reconciled = reconcileChats(chats, live, resolver, processes);
    if (agentId) {
      // `muxChats` excludes archived (`archivedAt`) and non-`mux-*` chats; never unarchive.
      const chat = chats.find((candidate) => candidate.agentId === agentId);
      if (!chat || !liveChat(chat, live, resolver, processes)) {
        return { reconnected: [], skipped: [agentId] };
      }
      const result = await reconnects.candidates(paseo, [agentId], [], { force });
      if (result.reconnected.length > 0) ctx.notifyOverviewDirty();
      return result;
    }
    const liveOwners = new Set<string>();
    for (const entry of reconciled.values()) liveOwners.add(entry.owner.agentId);
    const candidateIds: string[] = [];
    const nonLiveSkipped: string[] = [];
    for (const chat of chats) {
      if (liveOwners.has(chat.agentId)) candidateIds.push(chat.agentId);
      else nonLiveSkipped.push(chat.agentId);
    }
    const result = await reconnects.candidates(paseo, candidateIds, nonLiveSkipped, { force });
    if (result.reconnected.length > 0) ctx.notifyOverviewDirty();
    return result;
  });
}
