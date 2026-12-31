import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { sessionMatcher } from "./binding.js";
import type { HarnessHostContext } from "./harness/types.js";
import { createResolver } from "./harness/resolve.js";
import { StateStamper, TranscriptSummaryCache } from "./activity.js";
import { FinishedUnseenStore } from "./finished-unseen.js";
import { createMuxNotifier } from "./notifications.js";
import { PendingSteerStore } from "./pending-steers.js";
import { muxPendingSteersRpc, muxPendingSteersSub, type PendingSteersSnapshot } from "../shared/pending-steers.js";
import { remoteHostOf } from "../shared/remote.js";
import { createAttachCommands } from "./rpc-attach.js";
import { createActiveBackendResolver } from "./rpc-backend.js";
import type { ManagementContext, ManagementDeps } from "./rpc-context.js";
import { registerDiagnosticsRpc, registerOverviewRpc, registerRexStatusRpc, registerUsageGuardDisableRpc } from "./rpc-overview.js";
import { createOverviewSubscriptionHub, type OverviewSubscriptionHub } from "./rpc-overview-sub.js";
import { createPaneSeenNegativeCache, registerPaneSeenRpc } from "./rpc-pane-seen.js";
import { registerPastSessionsRpc } from "./rpc-past-sessions.js";
import { registerAgentRestartRpc, registerDuplicatesArchiveRpc, registerFoldersSuggestRpc, registerPaneCloseRpc, registerPaneCreateRpc, registerWorkspaceCreateRpc } from "./rpc-panes.js";
import { createStatusProbes } from "./rpc-probes.js";
import { registerCompanionRpc, registerQuotaRefreshRpcs } from "./rpc-quota.js";
import { registerHooksRpc } from "./rpc-hooks.js";
import { registerCurrentChatRpcs } from "./rpc-current-chat.js";
import { createReconnector, registerChatClosePanelRpc, registerChatReadyRpc, registerChatReconnectRpc, registerChatResyncRpc } from "./rpc-reconnect.js";
import { createStatePoller } from "./rpc-state-poll.js";
import { registerSteersSendNowRpc } from "./send-now.js";
import { checkDirectory } from "./rpc-support.js";

// The management RPCs live in `rpc-*.ts` by domain; this entry point keeps the public surface and wires them up.
export type { ManagementDeps } from "./rpc-context.js";
export { DEFAULT_FIND_ON_PATH_TTL_MS } from "./rpc-support.js";

const MAX_TRACKED_ARCHIVES = 512;

export function registerManagementRpcs(server: Pick<PluginServerContext, "handle">, deps: ManagementDeps): () => void {
  const check = deps.checkDirectory ?? checkDirectory;
  const home = () => (deps.homedir ?? homedir)();
  const resolver = deps.resolver ?? createResolver(deps.harnesses);
  const now = deps.now ?? Date.now;
  let stopped = false;
  const isStopped = () => stopped;
  const transcripts = deps.transcripts ?? new TranscriptSummaryCache();
  const stamper = new StateStamper();
  const sameSession = sessionMatcher(deps.harnesses);
  const finishedUnseen = deps.finishedUnseen ?? new FinishedUnseenStore({ now, sameSession });
  const notifier = createMuxNotifier({
    sameSession,
    send: deps.notifications?.send?.bind(deps.notifications),
    isViewing: (terminalId, paseoAgentId) => finishedUnseen.isViewing(terminalId, paseoAgentId),
    isHandledByHost: (terminalId, kind) => {
      if (remoteHostOf(terminalId) !== null) return false;
      const sessions = deps.openSessions?.activeForTerminal(terminalId);
      if (!sessions || sessions.length === 0) return false;
      if (kind === "blocked") {
        return sessions.some((session) => session.approvals.enabled === "on");
      }
      return true;
    },
  });
  const pendingSteers =
    deps.pendingSteers ??
    new PendingSteerStore(
      deps.openSessions
        ? { isActive: (agentId, owner) => deps.openSessions!.hasActive(agentId, owner) }
        : undefined,
    );
  const activeSteerSubscriptions = new Set<() => void>();
  const agentIdToTerminalId = new Map<string, string>();
  const terminalIdToAgentId = new Map<string, string>();
  const terminalIdToChatTitle = new Map<string, string>();
  const hostContext = (): HarnessHostContext => ({ home: home(), env: deps.env ?? process.env });
  const enabledMap = (enabled: (adapterId: string) => boolean): Record<string, boolean> =>
    Object.fromEntries(deps.harnesses.map((adapter) => [adapter.id, enabled(adapter.id)]));
  const backend = createActiveBackendResolver(deps, now);
  const lastRequiresAttention = new Map<string, boolean>();
  let overviewHub: OverviewSubscriptionHub | null = null;
  const notifyOverviewDirty = (): void => {
    overviewHub?.markDirty();
  };
  const unsubscribeBackendInvalidation = deps.subscribeBackendInvalidation?.(() => {
    backend.reset();
    overviewHub?.onBackendInvalidated();
  });
  const unsubscribeOverviewDirty = deps.subscribeOverviewDirty?.(notifyOverviewDirty);
  let currentArchiveSeq = 0;
  const lastArchivedSeq = new Map<string, number>();
  const unsubscribeAgentArchived = deps.subscribeAgentArchived?.((agentId) => {
    if (!agentId) return;
    currentArchiveSeq += 1;
    if (lastArchivedSeq.has(agentId)) {
      lastArchivedSeq.delete(agentId);
    } else if (lastArchivedSeq.size >= MAX_TRACKED_ARCHIVES) {
      const oldest = lastArchivedSeq.keys().next().value;
      if (oldest !== undefined) lastArchivedSeq.delete(oldest);
    }
    lastArchivedSeq.set(agentId, currentArchiveSeq);
    // An overview with a viewer's list missing keeps owners it cannot see, so an archived one has to go here.
    for (const [terminalId, owner] of terminalIdToAgentId) {
      if (owner !== agentId) continue;
      terminalIdToAgentId.delete(terminalId);
      terminalIdToChatTitle.delete(terminalId);
    }
  });

  const ctx: ManagementContext = {
    deps,
    resolver,
    now,
    home,
    check,
    hostContext,
    enabledMap,
    stamper,
    finishedUnseen,
    notifier,
    pendingSteers,
    agentIdToTerminalId,
    terminalIdToAgentId,
    terminalIdToChatTitle,
    backend,
    attach: createAttachCommands(deps, now, home),
    statePoll: createStatePoller({
      deps,
      now,
      backend,
      resolver,
      stamper,
      finishedUnseen,
      notifier,
      terminalIdToAgentId,
      terminalIdToChatTitle,
      isStopped,
      onSampled: notifyOverviewDirty,
    }),
    paneSeenCache: createPaneSeenNegativeCache(now),
    reconnects: createReconnector({ deps, now, isStopped }),
    probes: createStatusProbes({ deps, resolver, now, home, hostContext, transcripts }),
    lastRequiresAttention,
    notifyOverviewDirty,
    archiveSeq: () => currentArchiveSeq,
    wasArchivedSince: (agentId, sinceSeq) => {
      const seq = lastArchivedSeq.get(agentId);
      return seq !== undefined && seq > sinceSeq;
    },
  };

  const unsubscribeSettingsChange = deps.subscribeSettingsChange?.(() => {
    notifyOverviewDirty();
    void ctx.statePoll.syncBackground({ baselineNow: true });
  });

  registerFoldersSuggestRpc(server, ctx);
  registerOverviewRpc(server, ctx);
  overviewHub = createOverviewSubscriptionHub(server, ctx, { isStopped });
  registerDiagnosticsRpc(server, ctx);
  registerRexStatusRpc(server, ctx);
  registerUsageGuardDisableRpc(server, ctx);
  registerDuplicatesArchiveRpc(server, ctx);
  registerPastSessionsRpc(server, ctx);
  registerAgentRestartRpc(server, ctx);
  registerChatReadyRpc(server, ctx);
  const stopPaneViewing = registerPaneSeenRpc(server, ctx, { isStopped });
  registerChatReconnectRpc(server, ctx);
  registerChatResyncRpc(server, ctx, { isStopped });
  registerChatClosePanelRpc(server, ctx, { isStopped });
  registerCurrentChatRpcs(server, ctx, { isStopped });
  registerWorkspaceCreateRpc(server, ctx);
  registerPaneCreateRpc(server, ctx);
  registerPaneCloseRpc(server, ctx);
  registerCompanionRpc(server, ctx);
  registerQuotaRefreshRpcs(server, ctx);
  registerHooksRpc(server, ctx);

  registerSteersSendNowRpc(server, ctx.deps.openSessions, isStopped);
  server.handle(muxPendingSteersRpc, async ({ agentId }) => ctx.pendingSteers.get(agentId));
  server.handle(muxPendingSteersSub, ({ agentId }, context) => {
    if (stopped || context.signal.aborted) return;
    let closed = false;
    let liveUpdateQueued = false;
    let chain = Promise.resolve();
    const enqueue = (snapshot: PendingSteersSnapshot) => {
      chain = chain
        .then(() => {
          if (closed || stopped || context.signal.aborted) return;
          return context.push(snapshot);
        })
        .catch(() => {});
    };
    const unsubscribe = ctx.pendingSteers.subscribe(agentId, (snapshot) => {
      liveUpdateQueued = true;
      enqueue(snapshot);
    });
    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSteerSubscriptions.delete(cleanup);
      unsubscribe();
    };
    activeSteerSubscriptions.add(cleanup);
    context.signal.addEventListener("abort", cleanup, { once: true });
    // Push the initial snapshot on the next microtask so the handler returns (acknowledging the subscription) first.
    queueMicrotask(() => {
      if (closed || stopped || context.signal.aborted || liveUpdateQueued) return;
      enqueue(ctx.pendingSteers.get(agentId));
    });
  });

  void ctx.statePoll.syncBackground({ baselineNow: true });

  /** Stops the state-change loop and tears down active subscriptions (plugin shutdown). */
  return () => {
    stopped = true;
    unsubscribeBackendInvalidation?.();
    unsubscribeSettingsChange?.();
    unsubscribeOverviewDirty?.();
    unsubscribeAgentArchived?.();
    overviewHub?.stop();
    stopPaneViewing();
    for (const cleanup of [...activeSteerSubscriptions]) cleanup();
    activeSteerSubscriptions.clear();
    ctx.statePoll.stop();
    backend.reset();
    ctx.reconnects.clear();
    lastRequiresAttention.clear();
  };
}
