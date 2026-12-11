import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { HarnessHostContext } from "./harness/types.js";
import { createResolver } from "./harness/resolve.js";
import { StateStamper, TranscriptSummaryCache } from "./activity.js";
import { FinishedUnseenStore } from "./finished-unseen.js";
import { createAttachCommands } from "./rpc-attach.js";
import { createActiveBackendResolver } from "./rpc-backend.js";
import type { ManagementContext, ManagementDeps } from "./rpc-context.js";
import { registerDiagnosticsRpc, registerOverviewRpc, registerTargetRpc } from "./rpc-overview.js";
import { createPaneSeenNegativeCache, registerPaneSeenRpc } from "./rpc-pane-seen.js";
import { registerAgentRestartRpc, registerDuplicatesArchiveRpc, registerFoldersSuggestRpc, registerPaneCloseRpc, registerPaneCreateRpc, registerWorkspaceCreateRpc } from "./rpc-panes.js";
import { createStatusProbes } from "./rpc-probes.js";
import { registerCompanionRpc, registerQuotaRefreshRpcs } from "./rpc-quota.js";
import { createReconnector, registerChatReadyRpc, registerChatReconnectRpc } from "./rpc-reconnect.js";
import { createStatePoller } from "./rpc-state-poll.js";
import { checkDirectory } from "./rpc-support.js";

// The management RPCs live in `rpc-*.ts` by domain; this entry point keeps the public surface and wires them up.
export type { ManagementDeps } from "./rpc-context.js";
export { DEFAULT_FIND_ON_PATH_TTL_MS, clearFindOnPathCache, findOnPath, withDeadline, checkDirectory } from "./rpc-support.js";
export { FACTS_DEADLINE_MS } from "./rpc-probes.js";
export { DEFAULT_STATE_POLL_LEASE_MS } from "./rpc-state-poll.js";
export {
  PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS,
  PANE_SEEN_NEGATIVE_CACHE_FAST_MISSES,
  PANE_SEEN_NEGATIVE_CACHE_TTL_MS,
  PANE_SEEN_NEGATIVE_CACHE_STREAK_GRACE_MS,
  PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES,
  paneSeenNegativeCacheTtlMs,
} from "./rpc-pane-seen.js";
export { decodePluginPersistence, muxChats, reconcileChats, type MuxChat, type ReconciledTerminal } from "./rpc-chats.js";

export function registerManagementRpcs(server: Pick<PluginServerContext, "handle">, deps: ManagementDeps): () => void {
  const check = deps.checkDirectory ?? checkDirectory;
  const home = () => (deps.homedir ?? homedir)();
  const resolver = deps.resolver ?? createResolver(deps.harnesses);
  const now = deps.now ?? Date.now;
  let stopped = false;
  const isStopped = () => stopped;
  const transcripts = deps.transcripts ?? new TranscriptSummaryCache();
  const stamper = new StateStamper();
  const finishedUnseen = deps.finishedUnseen ?? new FinishedUnseenStore({ now });
  const agentIdToTerminalId = new Map<string, string>();
  const terminalIdToAgentId = new Map<string, string>();
  const hostContext = (): HarnessHostContext => ({ home: home(), env: deps.env ?? process.env });
  const enabledMap = (enabled: (adapterId: string) => boolean): Record<string, boolean> =>
    Object.fromEntries(deps.harnesses.map((adapter) => [adapter.id, enabled(adapter.id)]));
  const backend = createActiveBackendResolver(deps, now);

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
    agentIdToTerminalId,
    terminalIdToAgentId,
    backend,
    attach: createAttachCommands(deps, now),
    statePoll: createStatePoller({ deps, now, backend, stamper, finishedUnseen, terminalIdToAgentId, isStopped }),
    paneSeenCache: createPaneSeenNegativeCache(now),
    reconnects: createReconnector({ deps, now, isStopped }),
    probes: createStatusProbes({ deps, resolver, now, home, hostContext, transcripts }),
  };

  registerTargetRpc(server, ctx);
  registerFoldersSuggestRpc(server, ctx);
  registerOverviewRpc(server, ctx);
  registerDiagnosticsRpc(server, ctx);
  registerDuplicatesArchiveRpc(server, ctx);
  registerAgentRestartRpc(server, ctx);
  registerChatReadyRpc(server, ctx);
  registerPaneSeenRpc(server, ctx);
  registerChatReconnectRpc(server, ctx);
  registerWorkspaceCreateRpc(server, ctx);
  registerPaneCreateRpc(server, ctx);
  registerPaneCloseRpc(server, ctx);
  registerCompanionRpc(server, ctx);
  registerQuotaRefreshRpcs(server, ctx);

  /** Stops the state-change loop (plugin shutdown). */
  return () => {
    stopped = true;
    ctx.statePoll.stop();
    backend.reset();
    ctx.reconnects.clear();
  };
}
