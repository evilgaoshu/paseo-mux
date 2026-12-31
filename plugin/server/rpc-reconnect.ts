import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  muxChatClosePanelRpc,
  muxChatReadyRpc,
  muxChatReconnectRpc,
  muxChatResyncRpc,
  type ChatClosePanelOutput,
  type ChatResyncStatus,
  type ReconnectSkipReason,
} from "../shared/rpc.js";
import { listPaneTargets } from "./backend/targets.js";
import type { AgentInfo } from "./backend/protocol.js";
import type { ActiveBackend } from "./rpc-backend.js";
import { liveChat, muxChats, paneProcesses, reconcileChats } from "./rpc-chats.js";
import type { ManagementContext, ManagementDeps, PaseoApi } from "./rpc-context.js";
import { callerCanReadChat, CHAT_ACCESS_REFUSAL } from "./rpc-support.js";
import { createLogger } from "./log.js";

const transcriptLog = createLogger("transcript");

export interface ReconnectResult {
  reconnected: string[];
  skipped: string[];
  skipReasons?: Record<string, ReconnectSkipReason>;
}

/** What a reload needs: a call's `context.paseo`, or the plugin's long-lived handle. */
type ReloadHandle = { agents: { ref(agentId: string): unknown } };

/** Reloads bound Paseo chats so they reattach to their live panes, with a per-chat cooldown. */
export interface Reconnector {
  /** Forgets cooldowns that elapsed, and (when given) those of chats no longer listed. */
  prune(liveChatIds?: ReadonlySet<string>): void;
  /** Returns the reason a chat should be skipped right now, or `null` when eligible. */
  skipReason(id: string, options?: { force?: boolean }): ReconnectSkipReason | null;
  shouldSkip(id: string, options?: { force?: boolean }): boolean;
  candidates(
    paseo: ReloadHandle,
    candidateIds: readonly string[],
    initialSkipped?: readonly string[],
    options?: { force?: boolean; initialSkipReasons?: Readonly<Record<string, ReconnectSkipReason>> },
  ): Promise<ReconnectResult>;
  /** Forgets every cooldown (plugin shutdown). */
  clear(): void;
}

function buildReconnectResult(
  reconnected: string[],
  skipped: string[],
  skipReasons: Record<string, ReconnectSkipReason>,
): ReconnectResult {
  return Object.keys(skipReasons).length > 0
    ? { reconnected, skipped, skipReasons }
    : { reconnected, skipped };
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

  const parseRefreshedAgent = (snap: unknown): { archived: boolean; running: boolean } | null => {
    if (!snap || typeof snap !== "object") return null;
    const rec = snap as {
      agent?: { archivedAt?: unknown; status?: unknown; activeTurn?: unknown } | null;
      archivedAt?: unknown;
      status?: unknown;
      activeTurn?: unknown;
    };
    const agent = "agent" in rec ? rec.agent : rec;
    if (!agent || typeof agent !== "object") return null;
    return {
      archived: Boolean(agent.archivedAt),
      running: agent.status === "running" || Boolean(agent.activeTurn),
    };
  };

  const reloadPaseoAgent = async (
    paseo: ReloadHandle,
    agentId: string,
    options: { force?: boolean } = {},
  ): Promise<"reconnected" | ReconnectSkipReason> => {
    if (typeof paseo.agents?.ref !== "function") return "reload_failed";
    const ref = paseo.agents.ref(agentId) as unknown as {
      refresh?: () => Promise<unknown>;
      reload?: () => Promise<unknown>;
    };
    if (typeof ref?.reload !== "function") return "reload_failed";
    // `ref.reload()` sends `refresh_agent_request`, which unarchives an archived agent and interrupts
    // any running turn on Paseo. Re-verify live state via read-only `ref.refresh()` right before
    // reloading so a concurrent archive is never resurrected and background auto-reconnect never
    // cancels an in-flight user prompt.
    if (typeof ref.refresh === "function") {
      let snap: unknown;
      try {
        snap = await ref.refresh();
      } catch {
        return "reload_failed";
      }
      const parsed = parseRefreshedAgent(snap);
      if (!parsed || parsed.archived) return "pane_unavailable";
      if (!options.force && parsed.running) return "already_connected";
      if (isStopped()) return "stopped";
      const sessionsAfterRefresh = deps.openSessions?.byAgentId(agentId) ?? [];
      if (sessionsAfterRefresh.some((session) => session.state?.outcome !== "readonly")) {
        return "already_connected";
      }
      if (sessionsAfterRefresh.length > 0) {
        return options.force ? "pane_unavailable" : "already_connected";
      }
    }
    await ref.reload();
    return "reconnected";
  };

  const skipReasonFor = (id: string, options: { force?: boolean } = {}): ReconnectSkipReason | null => {
    if (isStopped()) return "stopped";
    const sessions = deps.openSessions?.byAgentId(id) ?? [];
    // Frozen (`outcome === "readonly"`) sessions remain in `openSessions` until closed.
    // Non-forced auto-reconnect short-circuits early with `"already_connected"` (avoiding backend/list I/O),
    // while `force: true` falls through to `liveChat(..., { openSessions })` in `registerChatReconnectRpc`,
    // which rejects permanently frozen chats with `"pane_unavailable"` so they are never unfrozen.
    const hasActiveSession = sessions.some((session) => session.state?.outcome !== "readonly");
    if (hasActiveSession || (!options.force && sessions.length > 0)) return "already_connected";
    if (reconnectInFlight.has(id)) return "in_flight";
    const last = reconnectLastAttempt.get(id);
    if (!options.force && last !== undefined && now() - last < reconnectCooldownMs) return "cooldown";
    return null;
  };

  const shouldSkipReconnect = (id: string, options: { force?: boolean } = {}): boolean =>
    skipReasonFor(id, options) !== null;

  const reconnectCandidates = async (
    paseo: ReloadHandle,
    candidateIds: readonly string[],
    initialSkipped: readonly string[] = [],
    options: { force?: boolean; initialSkipReasons?: Readonly<Record<string, ReconnectSkipReason>> } = {},
  ): Promise<ReconnectResult> => {
    pruneReconnectAttempts();
    const reconnected: string[] = [];
    const skipped: string[] = [...initialSkipped];
    const skipReasons: Record<string, ReconnectSkipReason> = { ...(options.initialSkipReasons ?? {}) };
    for (const id of candidateIds) {
      const reason = skipReasonFor(id, options);
      if (reason !== null) {
        skipped.push(id);
        skipReasons[id] = reason;
        continue;
      }
      reconnectInFlight.add(id);
      const attemptAt = now();
      reconnectLastAttempt.set(id, attemptAt);
      try {
        const outcome = await reloadPaseoAgent(paseo, id, options);
        if (outcome === "reconnected") reconnected.push(id);
        else {
          if (outcome === "pane_unavailable" || outcome === "already_connected" || outcome === "stopped") {
            if (reconnectLastAttempt.get(id) === attemptAt) reconnectLastAttempt.delete(id);
          }
          skipped.push(id);
          skipReasons[id] = outcome;
        }
      } catch {
        skipped.push(id);
        skipReasons[id] = "reload_failed";
      } finally {
        reconnectInFlight.delete(id);
      }
    }
    return buildReconnectResult(reconnected, skipped, skipReasons);
  };

  return {
    prune: pruneReconnectAttempts,
    skipReason: skipReasonFor,
    shouldSkip: shouldSkipReconnect,
    candidates: reconnectCandidates,
    clear: () => reconnectLastAttempt.clear(),
  };
}

export function registerChatReadyRpc(server: Pick<PluginServerContext, "handle">, { deps }: ManagementContext): void {
  server.handle(muxChatReadyRpc, async ({ terminalId, agentId }) => {
    let flushed = terminalId ? (deps.boundSessions?.flushHistory(terminalId) ?? 0) : 0;
    for (const session of agentId ? (deps.openSessions?.byAgentId(agentId) ?? []) : []) {
      session.flushHistory();
      flushed++;
    }
    transcriptLog.info("bind_history_ready", { terminalId, flushed });
    return { flushed };
  });
}

export function registerChatReconnectRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, resolver, reconnects } = ctx;
  server.handle(muxChatReconnectRpc, async ({ agentId, force }, { paseo }): Promise<ReconnectResult> => {
    if (agentId) {
      reconnects.prune();
      const earlyReason = reconnects.skipReason(agentId, { force });
      if (earlyReason !== null) {
        return { reconnected: [], skipped: [agentId], skipReasons: { [agentId]: earlyReason } };
      }
    }
    const { backendMode } = await deps.readSettings();
    let active: ActiveBackend;
    try {
      // Reconnect must never spawn the backend on its own.
      active = await ctx.backend.resolve(backendMode);
    } catch {
      return agentId
        ? { reconnected: [], skipped: [agentId], skipReasons: { [agentId]: "backend_unavailable" } }
        : { reconnected: [], skipped: [] };
    }
    const [agents, chats] = await Promise.all([
      listPaneTargets(active.req, { includePlain: true }),
      muxChats(paseo, deps.harnesses),
    ]);
    reconnects.prune(new Set(chats.map((chat) => chat.agentId)));
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const processes = await paneProcesses(chats, live, resolver, active.req);
    const liveOptions = { openSessions: deps.openSessions };
    const reconciled = reconcileChats(chats, live, resolver, processes, liveOptions);
    if (agentId) {
      // `muxChats` excludes archived (`archivedAt`) and non-`mux-*` chats; never unarchive.
      const chat = chats.find((candidate) => candidate.agentId === agentId);
      if (!chat || !liveChat(chat, live, resolver, processes, liveOptions)) {
        return { reconnected: [], skipped: [agentId], skipReasons: { [agentId]: "pane_unavailable" } };
      }
      const result = await reconnects.candidates(paseo, [agentId], [], { force });
      if (result.reconnected.length > 0) ctx.notifyOverviewDirty();
      return result;
    }
    const liveOwners = new Set<string>();
    for (const entry of reconciled.values()) liveOwners.add(entry.owner.agentId);
    const candidateIds: string[] = [];
    const nonLiveSkipped: string[] = [];
    const nonLiveSkipReasons: Record<string, ReconnectSkipReason> = {};
    for (const chat of chats) {
      if (liveOwners.has(chat.agentId)) candidateIds.push(chat.agentId);
      else {
        nonLiveSkipped.push(chat.agentId);
        nonLiveSkipReasons[chat.agentId] = "pane_unavailable";
      }
    }
    const result = await reconnects.candidates(paseo, candidateIds, nonLiveSkipped, {
      force,
      initialSkipReasons: nonLiveSkipReasons,
    });
    if (result.reconnected.length > 0) ctx.notifyOverviewDirty();
    return result;
  });
}

export interface ChatResyncResult {
  synced: boolean;
  status: ChatResyncStatus;
  reason?: string;
  errorCleared?: boolean;
}

async function readPaseoAgentStatus(paseo: PaseoApi | undefined, agentId: string): Promise<string | null> {
  if (typeof paseo?.agents?.ref !== "function") return null;
  const ref = paseo.agents.ref(agentId) as unknown as {
    refresh?: () => Promise<unknown>;
  };
  if (typeof ref?.refresh !== "function") return null;
  const refreshed = await ref.refresh().catch(() => null);
  if (!refreshed || typeof refreshed !== "object") return null;
  const record = refreshed as { agent?: { status?: unknown } | null; status?: unknown };
  const status =
    record.agent && typeof record.agent === "object"
      ? record.agent.status
      : record.status;
  return typeof status === "string" ? status : null;
}

export function registerChatResyncRpc(
  server: Pick<PluginServerContext, "handle">,
  ctx: ManagementContext,
  options?: { isStopped?: () => boolean },
): void {
  const { deps } = ctx;
  server.handle(muxChatResyncRpc, async ({ agentId }, { paseo }): Promise<ChatResyncResult> => {
    const stopped = options?.isStopped ? options.isStopped() : ctx.reconnects?.skipReason(agentId) === "stopped";
    if (stopped) {
      return { synced: false, status: "stopped", reason: "stopped" };
    }
    const sessions = deps.openSessions?.byAgentId(agentId) ?? [];
    if (sessions.length === 0) {
      return { synced: false, status: "disconnected", reason: "not_connected" };
    }
    const activeSession = sessions.find((session) => session.state?.outcome !== "readonly");
    if (!activeSession) {
      return { synced: false, status: "readonly", reason: "session_readonly" };
    }
    const res = await activeSession.live.resync();
    if (res.status === "readonly") {
      return { synced: false, status: "readonly", reason: res.reason };
    }
    if (res.status === "unknown") {
      return {
        synced: res.reason !== "validation_failed",
        status: "unknown",
        reason: res.reason,
        errorCleared: false,
      };
    }
    if (res.status === "busy") {
      ctx.notifyOverviewDirty();
      return {
        synced: true,
        status: "busy",
        reason: res.reason,
        errorCleared: true,
      };
    }
    const paseoStatus = await readPaseoAgentStatus(paseo, agentId);
    const shouldClearError =
      (paseoStatus === null || paseoStatus === "error") &&
      !res.hasPendingApproval &&
      res.activeTurn === null;
    const errorCleared = shouldClearError ? activeSession.live.clearPaseoErrorIfIdle() : false;
    ctx.notifyOverviewDirty();
    return {
      synced: true,
      status: "idle",
      reason: res.reason,
      errorCleared,
    };
  });
}

export function registerChatClosePanelRpc(
  server: Pick<PluginServerContext, "handle">,
  ctx: ManagementContext,
  options?: { isStopped?: () => boolean },
): void {
  const { deps } = ctx;
  server.handle(muxChatClosePanelRpc, async ({ agentId }, { paseo }): Promise<ChatClosePanelOutput> => {
    const stopped = () => (options?.isStopped ? options.isStopped() : ctx.reconnects?.skipReason(agentId) === "stopped");
    // Asked before the chat is held or its screen read.
    const readable = !stopped() && (await callerCanReadChat(paseo, agentId));
    if (stopped()) {
      return { result: "refused", reason: "Mux plugin is stopping." };
    }
    if (!readable) {
      return { result: "refused", reason: CHAT_ACCESS_REFUSAL };
    }
    const sessions = deps.openSessions?.byAgentId(agentId) ?? [];
    if (sessions.length === 0) {
      return { result: "refused", reason: "This chat is not connected to a live terminal session." };
    }
    const activeSession = sessions.find((session) => session.state?.outcome !== "readonly");
    if (!activeSession) {
      return { result: "refused", reason: "This conversation is read-only." };
    }
    const res = await activeSession.closeTerminalOverlay();
    if (res.result === "closed" || res.result === "still_open" || res.result === "unknown") {
      ctx.notifyOverviewDirty();
    }
    return res;
  });
}
