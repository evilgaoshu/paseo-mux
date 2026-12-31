import { isAbsolute } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxDiagnosticsRpc, muxOverviewRpc, muxRexStatusRpc, muxUsageGuardDisableRpc, type BackendsHealth, type MuxOverview, type OverviewAgent, type OverviewTab, type OverviewWorkspace, type PaneCloseIdentity, type SessionHookStatus } from "../shared/rpc.js";
import type { BackendMode } from "../shared/settings.js";
import { sessionRefOf } from "./binding.js";
import { displayTitle, isShellPs1Title } from "../shared/labels.js";
import { remoteHostOf } from "../shared/remote.js";
import { probeRexBinaryStatus } from "./cli-versions.js";
import { buildDiagnostics, type DiagnosticsInput } from "./diagnostics.js";
import { PLUGIN_VERSION } from "./plugin-version.js";
import { disablePaseoUsagePolling } from "./paseo-usage-guard.js";
import { mayReloadChats } from "./host.js";
import { processInstanceId } from "./backend/process-instance.js";
import { isDefaultBlockingSubprocessReaderDisabled } from "./backend/blocking-subprocess.js";
import { listPaneTargets, mergePlainPanes } from "./backend/targets.js";
import { resolveDiagnosticsSessionRefLayer } from "./backend/session-ref.js";
import { type AgentInfo, type IntegrationInfo, IntegrationListResultSchema, type PaneProcessInfo, TabListResultSchema, WorkspaceListResultSchema } from "./backend/protocol.js";
import type { PaneBackendClient } from "./backend/composite.js";
import { mergeIntegrations } from "./backend/composite-merge.js";
import { bothSucceeded } from "./rpc-backend.js";
import { livePaneIdentities } from "./finished-unseen-identity.js";
import { cacheInfo } from "./activity.js";
import { summarizePendingDecision } from "./approvals-summary.js";
import type { ObservabilityLiveInput } from "./observability.js";
import { backendKindOfId, shellQuoteArg } from "./rpc-attach.js";
import { muxChats, occupantReplaced, ownerAdapter, paneProcesses, reconcileChats, type MuxChat } from "./rpc-chats.js";
import type { ManagementContext, PaseoApi } from "./rpc-context.js";
import { FACTS_DEADLINE_MS, fetchCachedPaneProcess, type AgentFacts } from "./rpc-probes.js";
import { errorMessage, withDeadline } from "./rpc-support.js";

function sampleProcessPid(proc: PaneProcessInfo | null | undefined): number | null {
  if (!proc) return null;
  if (proc.foreground_process_group_id && proc.foreground_process_group_id > 0) {
    return proc.foreground_process_group_id;
  }
  if (proc.foreground_processes[0]?.pid && proc.foreground_processes[0].pid > 0) {
    return proc.foreground_processes[0].pid;
  }
  if (proc.shell_pid && proc.shell_pid > 0) {
    return proc.shell_pid;
  }
  return null;
}

function isKnownDirectLaunch(proc: PaneProcessInfo | null | undefined): boolean {
  return Boolean(
    proc &&
      typeof proc.shell_pid === "number" &&
      proc.shell_pid > 0 &&
      typeof proc.foreground_process_group_id === "number" &&
      proc.foreground_process_group_id > 0 &&
      proc.shell_pid === proc.foreground_process_group_id,
  );
}

export interface BuildOverviewSnapshotOptions {
  paseo: PaseoApi;
  /** `mayReloadChats(context)`: whether this call may start the automatic reconnect. */
  mayReload: boolean;
  noAutoStart: boolean;
  renewPollLease: boolean;
  lastRequiresAttention: Map<string, boolean>;
  /** Optional wrapper around the synchronous unseen/prune observation block (used by the subscription hub to avoid self-retriggering). */
  runUnseenSync?: (fn: () => void) => void;
  /** Chats already read with this viewer's own handle, and `ctx.archiveSeq()` from before that read. */
  listing?: { result: PromiseSettledResult<MuxChat[]>; archiveSeq: number };
  /** `false`: leave the server-wide state alone, another build of the same flush covers it. */
  observe?: boolean;
  /** Some viewer's list is missing, so a chat that is not listed here may still exist: nothing is dropped for that. */
  partial?: boolean;
}

export async function buildOverviewSnapshot(
  ctx: ManagementContext,
  { paseo, mayReload, noAutoStart, renewPollLease, lastRequiresAttention, runUnseenSync, listing, observe = true, partial = false }: BuildOverviewSnapshotOptions,
): Promise<MuxOverview> {
  const {
    deps, resolver, now, enabledMap, stamper, finishedUnseen, notifier, agentIdToTerminalId, terminalIdToAgentId, terminalIdToChatTitle,
    attach, statePoll, paneSeenCache, reconnects, probes,
  } = ctx;

  await finishedUnseen.load();
  const { piEnabled, backendMode, defaultLaunchBackend, herdrCoreSocketPath, rexBin, enabled: enabledFor, notificationsEnabled: notificationsSetting } = await deps.readSettings();
  const notificationsEnabled = notificationsSetting ?? true;
  if (renewPollLease) await statePoll.ensure();
  const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
  const archiveSeqBeforeChats = listing?.archiveSeq ?? ctx.archiveSeq();
  const [chatResult, backendResult, { companion, companions }, paseoUsageGuard] = await Promise.all([
    listing?.result ?? muxChats(paseo, deps.harnesses).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    ),
    ctx.backend.resolve(backendMode, { intent: { defaultLaunchBackend, herdrCoreSocketPath, rexBin } }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    ),
    probes.readCompanions(),
    probes.readUsageGuard(),
  ]);
  const chats = chatResult.status === "fulfilled" ? chatResult.value : [];
  const freshChats = () => chats.filter((chat) => !ctx.wasArchivedSince(chat.agentId, archiveSeqBeforeChats));
  if (observe) {
    reconnects.prune(chatResult.status === "fulfilled" && !partial ? new Set(freshChats().map((chat) => chat.agentId)) : undefined);
  }
  const chatError = chatResult.status === "rejected" ? errorMessage(chatResult.reason) : null;
  const enabledHarnesses = enabledMap(enabled);
  const unavailable = (error: unknown, backends?: BackendsHealth): MuxOverview => ({
    piEnabled, enabledHarnesses, connection: { status: "unavailable" as const, error: errorMessage(error) },
    companion, companions, paseoUsageGuard, ...(backends ? { backends } : {}),
    ...(defaultLaunchBackend ? { defaultLaunchBackend } : {}), workspaces: [], chatError,
  });
  if (backendResult.status === "rejected") {
    const err = backendResult.reason as Error & { backends?: BackendsHealth };
    return unavailable(err, err?.backends);
  }
  const active = backendResult.value;
  try {
    // When the listings were requested: orders this overview's observations against the poll loop's (see `observePane`).
    const listedAt = now();
    const [workspaces, tabs, paneListing, agentListing] = await Promise.all([
      active.req("workspace.list", {}).then((r) => WorkspaceListResultSchema.parse(r).workspaces),
      active.req("tab.list", {}).then((r) => TabListResultSchema.parse(r).tabs),
      active.listPanes(),
      active.listAgents(),
    ]);
    const panes = paneListing.panes;
    const rawAgents = agentListing.agents;
    // Plain shells and other programs are listed too (`agent: null`); they carry no agent facts.
    const agents = mergePlainPanes(rawAgents, panes);
    const isPlain = (agent: AgentInfo) => !agent.agent;
    const processCache = new Map<string, Promise<PaneProcessInfo | null>>();
    const hasRexPane = agents.some((agent) => backendKindOfId(agent.terminal_id) === "rex");
    const live = new Map(agents.map((agent) => [agent.terminal_id, agent]));
    const [programs, rexPath, fetchedProcesses] = await Promise.all([
      probes.readPrograms(active.req, agents.filter(isPlain), processCache),
      hasRexPane && (deps.rexClient || deps.findRex) ? attach.findRexBinary(rexBin) : Promise.resolve(null),
      paneProcesses(chats, live, resolver, active.req),
    ]);
    const rexBinCommand = rexPath && isAbsolute(rexPath) ? shellQuoteArg(rexPath) : "rex";
    for (const [terminalId, proc] of fetchedProcesses) {
      const target = live.get(terminalId);
      if (target && !processCache.has(target.pane_id)) {
        processCache.set(target.pane_id, Promise.resolve(proc));
      }
    }
    const initialChats = freshChats();
    const initialReconciled = reconcileChats(initialChats, live, resolver, fetchedProcesses, { openSessions: deps.openSessions });
    const localAgents = agents.filter(
      (agent) => (remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) === null,
    );
    const workingAgents = agents.filter((agent) => !isPlain(agent) && agent.agent_status === "working");
    const isRestartEligible = (agent: AgentInfo): boolean => {
      if (isPlain(agent)) return false;
      if ((remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null) return false;
      const resolved = ownerAdapter(initialReconciled, agent, resolver);
      const adapter = resolved && enabled(resolved.id) ? resolved : undefined;
      return Boolean(adapter?.launch && adapter.resumeArgs && agent.agent_session);
    };
    const restartCandidates = agents.filter(isRestartEligible);
    const resolveAttach = attach.createAttachResolver();
    const [inputReady, blockingSubprocesses, restartProcesses, attachSpecs, , facts] = await Promise.all([
      probes.readInputReady(active.req, agents, initialReconciled, enabled, processCache, active.capabilities),
      probes.readBlockingSubprocesses(active.req, workingAgents, fetchedProcesses, processCache),
      Promise.all(
        restartCandidates.map(async (agent): Promise<[string, PaneProcessInfo | null]> => {
          const proc = fetchedProcesses.has(agent.terminal_id)
            ? fetchedProcesses.get(agent.terminal_id) ?? null
            : await fetchCachedPaneProcess(active.req, agent.pane_id, processCache);
          return [agent.terminal_id, proc];
        }),
      ).then((entries) => new Map(entries)),
      Promise.all(
        agents.map(async (agent): Promise<[AgentInfo, { command: string; args: string[] } | null]> => [
          agent,
          await resolveAttach(
            agent.terminal_id,
            { workspaceId: agent.workspace_id, tabId: agent.tab_id },
            active.capabilities?.(agent.pane_id),
          ),
        ]),
      ).then((entries) => new Map(entries)),
      Promise.all(
        agents.map((agent) =>
          fetchedProcesses.has(agent.terminal_id)
            ? Promise.resolve(fetchedProcesses.get(agent.terminal_id) ?? null)
            : fetchCachedPaneProcess(active.req, agent.pane_id, processCache),
        ),
      ),
      Promise.all(
        agents.map(async (agent): Promise<[string, AgentFacts]> => {
          const owner = ownerAdapter(initialReconciled, agent, resolver);
          // A pane with no agent has no session file: nothing is read for it.
          const activeOwner = owner && enabled(owner.id) && !isPlain(agent) ? owner : undefined;
          return [agent.terminal_id, await probes.readFacts(agent, initialReconciled.get(agent.terminal_id)?.owner.lastActivityAt ?? null, activeOwner)];
        }),
      ).then((entries) => new Map(entries)),
    ]);
    // If a live pane's input mode upgraded (e.g. Pi companion loaded via manual `/reload`) or its cached
    // foreground process indicates replacement before an open session ran its fallback reconcile timer,
    // reconcile it with uncached validation now so it freezes and releases `paneClaims` before overview
    // offers a fresh bind (and never drops a healthy active session on a stale cached snapshot).
    const staleOpenSessions = (deps.openSessions?.all() ?? []).filter((session) => {
      if (session.state?.outcome !== "active") return false;
      const occupant = session.state.binding?.occupant;
      const terminalId = session.state.binding?.terminalId;
      if (!occupant || !terminalId || !session.adapter) return false;
      const liveMode = inputReady.get(terminalId);
      if (
        occupant.instanceId &&
        session.adapter.isOccupantInputModeCompatible &&
        liveMode &&
        !session.adapter.isOccupantInputModeCompatible(occupant.instanceId, liveMode)
      ) {
        return true;
      }
      const proc = fetchedProcesses.get(terminalId);
      return Boolean(proc && occupantReplaced(session.adapter, occupant, proc));
    });
    if (staleOpenSessions.length > 0) {
      await Promise.allSettled(
        staleOpenSessions.map((session) => withDeadline(session.live.reconcile(), FACTS_DEADLINE_MS)),
      );
    }
    const liveChats = freshChats();
    const reconciled = reconcileChats(liveChats, live, resolver, fetchedProcesses, {
      openSessions: deps.openSessions,
      inputModes: inputReady,
    });
    if (!noAutoStart && mayReload && deps.openSessions && reconciled.size > 0) {
      const ownerIds = [...reconciled.values()].map((entry) => entry.owner.agentId);
      // Runs on after this call returns, when Paseo 0.23.0 has closed the call's `paseo`. The ids are still only the
      // ones the caller's own handle listed.
      void reconnects.candidates(deps.longLivedPaseo?.() ?? paseo, ownerIds).catch(() => undefined);
    }
    const cachedProcesses = new Map(
      await Promise.all([...processCache.entries()].map(async ([paneId, pending]): Promise<[string, PaneProcessInfo | null]> => [paneId, await pending])),
    );
    const localInstanceIds = new Map<number, string | null>();
    if (deps.readProcessInstanceId || !isDefaultBlockingSubprocessReaderDisabled()) {
      const uniqueLocalPids = new Set<number>();
      for (const agent of localAgents) {
        const proc = fetchedProcesses.get(agent.terminal_id) ?? cachedProcesses.get(agent.pane_id) ?? null;
        if (!proc) continue;
        if (
          !proc.foreground_unknown &&
          typeof proc.foreground_process_group_id === "number" &&
          Number.isSafeInteger(proc.foreground_process_group_id) &&
          proc.foreground_process_group_id > 0
        ) {
          uniqueLocalPids.add(proc.foreground_process_group_id);
        }
        if (typeof proc.shell_pid === "number" && Number.isSafeInteger(proc.shell_pid) && proc.shell_pid > 0) {
          uniqueLocalPids.add(proc.shell_pid);
        }
      }
      const readId = deps.readProcessInstanceId ?? ((pid: number) => processInstanceId(pid));
      await Promise.all(
        [...uniqueLocalPids].map(async (pid) => {
          try {
            const id = await readId(pid);
            localInstanceIds.set(pid, id?.trim() ? id.trim().slice(0, 160) : null);
          } catch {
            localInstanceIds.set(pid, null);
          }
        }),
      );
    }
    // Keep each stamp current with what the backend says now (idempotent with the loop), so a change never leaves a gap before the next sample.
    if (deps.statePollMs) {
      const seen = now();
      for (const agent of agents) if (!isPlain(agent) && !agent.stale) stamper.observe(agent.terminal_id, agent.agent_status, agent.state_change_seq, seen);
      // A one-off sight (noAutoStart while the loop is idle) doesn't make sampling continuous again.
      if (!statePoll.isPolling()) stamper.markGap();
    }
    if (observe && chatResult.status === "fulfilled") {
      if (!partial) {
        agentIdToTerminalId.clear();
        terminalIdToAgentId.clear();
        terminalIdToChatTitle.clear();
      }
      for (const chat of liveChats) {
        agentIdToTerminalId.set(chat.agentId, chat.terminalId);
        paneSeenCache.delete(chat.agentId);
      }
      for (const [terminalId, entry] of reconciled) {
        // With a partial list, an owner that is not in it may just be a chat of the viewer whose list is missing.
        const previous = terminalIdToAgentId.get(terminalId);
        if (previous !== undefined && !liveChats.some((chat) => chat.agentId === previous)) continue;
        terminalIdToAgentId.set(terminalId, entry.owner.agentId);
        const ownerTitle = entry.owner.title?.trim();
        if (ownerTitle) terminalIdToChatTitle.set(terminalId, ownerTitle);
        else terminalIdToChatTitle.delete(terminalId);
      }
    }
    if (observe && !noAutoStart) {
      const observeAndPrune = () => {
        for (const agent of agents) {
          if (isPlain(agent)) continue;
          const bound = reconciled.get(agent.terminal_id);
          const fact = facts.get(agent.terminal_id)!;
          const resolved = ownerAdapter(reconciled, agent, resolver);
          const adapter = resolved && enabled(resolved.id) ? resolved : undefined;
          const sessionRef = sessionRefOf(agent);
          const paseoAgentId = partial ? terminalIdToAgentId.get(agent.terminal_id) : (bound?.owner.agentId ?? null);
          const newlyFinishedUnseen = finishedUnseen.observePane({
            terminalId: agent.terminal_id,
            sessionRef,
            status: agent.agent_status,
            completionSeq: agent.completion_seq ?? null,
            lastAssistantAt: fact.transcriptRead ? fact.summary.lastAssistantAt : undefined,
            paseoAgentId,
            plain: false,
            agentKind: agent.agent ?? null,
            stateChangeSeq: agent.state_change_seq,
            observedAt: listedAt,
            ...(agent.stale ? { stale: true } : {}),
          });
          notifier.observePane({
            terminalId: agent.terminal_id,
            paneId: agent.pane_id,
            sessionRef,
            status: agent.agent_status,
            blockedOn: agent.blocked_on ?? null,
            agentKind: agent.agent ?? null,
            harness: adapter?.label ?? agent.display_agent ?? null,
            title: displayTitle(agent, partial ? terminalIdToChatTitle.get(agent.terminal_id) : bound?.owner.title),
            name: agent.name ?? null,
            cwd: agent.cwd ?? agent.foreground_cwd ?? null,
            paseoAgentId,
            plain: false,
            stateChangeSeq: agent.state_change_seq,
            observedAt: listedAt,
            newlyFinishedUnseen,
            notificationsEnabled,
            ...(agent.stale ? { stale: true } : {}),
          });
        }
        if (chatResult.status === "fulfilled") {
          const activeChatIds = new Set(liveChats.map((chat) => chat.agentId));
          for (const [terminalId, entry] of reconciled) {
            const owner = entry.owner;
            if (typeof owner.requiresAttention === "boolean") {
              const prevAttention = lastRequiresAttention.get(owner.agentId);
              if (prevAttention === true && owner.requiresAttention === false) {
                finishedUnseen.clearTerminal(terminalId);
              }
              lastRequiresAttention.set(owner.agentId, owner.requiresAttention);
            }
          }
          for (const id of lastRequiresAttention.keys()) {
            if (!partial && !activeChatIds.has(id)) lastRequiresAttention.delete(id);
          }
        }
        // Only a pane gone from both listings, on a backend that answered both, is pruned.
        const liveIdentities = livePaneIdentities(agents, panes);
        const healthyBackends = bothSucceeded(agentListing.succeededBackends, paneListing.succeededBackends);
        finishedUnseen.prune(liveIdentities, healthyBackends);
        notifier.prune(liveIdentities, healthyBackends);
      };
      if (runUnseenSync) runUnseenSync(observeAndPrune);
      else observeAndPrune();
    }
    const paneLabel = new Map(
      panes.map((pane) => {
        const trimmed = pane.label?.trim() || null;
        return [pane.pane_id, trimmed && !isShellPs1Title(trimmed) ? trimmed : null];
      }),
    );
    // Pane numbers: the backend's own when it sends one, else the 1-based position among the tab's panes in list order.
    const paneNumber = new Map<string, number>();
    const perTab = new Map<string, number>();
    for (const pane of panes) {
      const position = (perTab.get(pane.tab_id) ?? 0) + 1;
      perTab.set(pane.tab_id, position);
      paneNumber.set(pane.pane_id, pane.number ?? position);
    }
    const tabNumber = new Map(tabs.map((tab) => [tab.tab_id, tab.number]));
    const out: OverviewWorkspace[] = [...workspaces].sort((a, b) => a.number - b.number).map((workspace) => {
      const firstPane = panes
        .filter((pane) => pane.workspace_id === workspace.workspace_id)
        .sort((a, b) => (tabNumber.get(a.tab_id) ?? 0) - (tabNumber.get(b.tab_id) ?? 0))[0];
      const overviewTabs: OverviewTab[] = tabs
        .filter((tab) => tab.workspace_id === workspace.workspace_id)
        .sort((a, b) => a.number - b.number)
        .map((tab) => ({
          tabId: tab.tab_id,
          number: tab.number,
          label: tab.label,
          focused: tab.focused,
          status: tab.agent_status,
          agents: agents.filter((agent) => agent.tab_id === tab.tab_id).map((agent): OverviewAgent => {
            // A disabled adapter is hidden (no provider link, no restart); its bound chats stay openable.
            const resolved = ownerAdapter(reconciled, agent, resolver);
            const adapter = resolved && enabled(resolved.id) ? resolved : undefined;
            const plain = isPlain(agent);
            const program = plain ? programs.get(agent.terminal_id) ?? null : null;
            const bound = reconciled.get(agent.terminal_id);
            const fact = facts.get(agent.terminal_id)!;
            // A stamp counts only while it still matches the status and sequence the backend reports now.
            const stamp = stamper.get(agent.terminal_id);
            const stampCurrent = stamp !== null && stamp.status === agent.agent_status && stamp.seq === agent.state_change_seq;
            const model = fact.summary.model;
            const backendKind = backendKindOfId(agent.terminal_id);
            const processInfo = fetchedProcesses.get(agent.terminal_id) ?? cachedProcesses.get(agent.pane_id) ?? null;
            const isRemote = (remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) !== null;
            const isLocal = !isRemote;
            let pendingDecision: OverviewAgent["pendingDecision"] = null;
            let terminalOverlay: OverviewAgent["terminalOverlay"];
            let backgroundShellCount: number | undefined;
            let backgroundTaskCount: number | undefined;
            if (!plain && bound && deps.openSessions) {
              const matching = deps.openSessions
                .byAgentId(bound.owner.agentId)
                .filter(
                  (session) =>
                    !session.isAborted &&
                    session.state.outcome === "active" &&
                    session.state.connected &&
                    session.state.binding.terminalId === agent.terminal_id,
                );
              const activeMatch = matching.at(-1);
              if (activeMatch) {
                if (!isRemote && agent.agent_status === "blocked") {
                  const pending = activeMatch.approvals.currentPendingDecision();
                  pendingDecision = pending ? summarizePendingDecision(pending) : null;
                }
                const overlay = activeMatch.state.terminalOverlay;
                if (overlay === "open" || overlay === "unknown") {
                  terminalOverlay = overlay;
                }
                backgroundShellCount = activeMatch.state.backgroundShellCount ?? undefined;
                backgroundTaskCount = activeMatch.state.backgroundTaskCount ?? undefined;
              }
            }
            const lastReply: OverviewAgent["lastReply"] =
              !plain && !isRemote && fact.transcriptRead && fact.summary.lastAssistantExcerpt
                ? { text: fact.summary.lastAssistantExcerpt, at: fact.summary.lastAssistantExcerptAt }
                : null;
            const fgPid =
              processInfo &&
              !processInfo.foreground_unknown &&
              typeof processInfo.foreground_process_group_id === "number" &&
              Number.isSafeInteger(processInfo.foreground_process_group_id) &&
              processInfo.foreground_process_group_id > 0
                ? processInfo.foreground_process_group_id
                : null;
            const shellPid =
              processInfo &&
              typeof processInfo.shell_pid === "number" &&
              Number.isSafeInteger(processInfo.shell_pid) &&
              processInfo.shell_pid > 0
                ? processInfo.shell_pid
                : null;
            const closeIdentity: PaneCloseIdentity | undefined =
              !plain || processInfo !== null || program !== null
                ? {
                    plain,
                    agentKind: plain ? null : (agent.agent ?? null),
                    sessionRef: plain ? null : sessionRefOf(agent),
                    ...(plain ? { isShell: program?.isShell ?? false, program: program?.processName ?? null } : {}),
                    pid: fgPid,
                    processInstanceId: isLocal && fgPid !== null ? (localInstanceIds.get(fgPid) ?? null) : null,
                    shellPid,
                    shellInstanceId: isLocal && shellPid !== null ? (localInstanceIds.get(shellPid) ?? null) : null,
                  }
                : undefined;
            const sampledPid = sampleProcessPid(processInfo);
            const sampledTty = processInfo?.tty?.trim() ? processInfo.tty.trim().slice(0, 120) : null;
            return {
              ...(backendKind ? { backend: backendKind } : {}),
              terminalId: agent.terminal_id,
              paneId: agent.pane_id,
              name: agent.name ?? null,
              title: displayTitle(agent, bound?.owner.title),
              kind: agent.agent ?? null,
              // A plain pane has no harness and no chat; it can only be opened as a terminal.
              harness: plain ? null : adapter?.label ?? null,
              provider: adapter && !plain ? `mux-${adapter.id}` : null,
              status: plain ? "unknown" : agent.agent_status,
              cwd: agent.cwd ?? agent.foreground_cwd ?? null,
              paseoAgentId: bound?.owner.agentId ?? null,
              duplicateChatIds: bound?.duplicates.map((chat) => chat.agentId) ?? [],
              // Empty when the pane's backend has no command to reach it from another terminal.
              attachCommand: attach.attachCommandFor(
                agent.terminal_id,
                { workspaceId: agent.workspace_id, tabId: agent.tab_id },
                { rexBinCommand },
              ),
              attach: attachSpecs.get(agent) ?? null,
              inputReady: (() => {
                const mode = inputReady.get(agent.terminal_id) ?? null;
                return mode === null ? null : mode === "companion";
              })(),
              inputMode: inputReady.get(agent.terminal_id) ?? null,
              canRestart: isRestartEligible(agent) && !isKnownDirectLaunch(restartProcesses.get(agent.terminal_id)),
              sessionRef: !plain && isRemote ? sessionRefOf(agent) : null,
              paneNumber: paneNumber.get(agent.pane_id) ?? null,
              paneLabel: paneLabel.get(agent.pane_id) ?? null,
              plain,
              program: program?.name ?? null,
              isShell: program?.isShell ?? false,
              lastActivityAt: fact.lastActivity?.at ?? null,
              lastActivitySource: fact.lastActivity?.source ?? null,
              stateChangedAt: stampCurrent ? stamp.at : null,
              stateChangedExact: stampCurrent ? stamp.exact : false,
              stateChangeSeq: agent.state_change_seq,
              sessionStartedAt: fact.summary.sessionStartedAt,
              lastAssistantAt: fact.summary.lastAssistantAt,
              model,
              cache: cacheInfo(model, fact.summary),
              finishedUnseen: plain || (agent.agent_status !== "idle" && agent.agent_status !== "done")
                ? false
                : finishedUnseen.isUnseen(agent.terminal_id, sessionRefOf(agent), agent.agent ?? null),
              blockingSubprocess: !plain && agent.agent_status === "working"
                ? (blockingSubprocesses.get(agent.terminal_id) ?? null)
                : null,
              pendingDecision,
              lastReply,
              ...(sampledPid ? { pid: sampledPid } : {}),
              ...(sampledTty ? { tty: sampledTty } : {}),
              ...(closeIdentity ? { closeIdentity } : {}),
              ...(terminalOverlay ? { terminalOverlay } : {}),
              ...(backgroundShellCount !== undefined ? { backgroundShellCount } : {}),
              ...(backgroundTaskCount !== undefined ? { backgroundTaskCount } : {}),
            };
          }),
        }));
      return {
        ...(backendKindOfId(workspace.workspace_id) ? { backend: backendKindOfId(workspace.workspace_id) } : {}),
        workspaceId: workspace.workspace_id,
        number: workspace.number,
        label: workspace.label,
        focused: workspace.focused,
        cwd: firstPane?.cwd ?? firstPane?.foreground_cwd ?? null,
        status: workspace.agent_status,
        tabs: overviewTabs,
      };
    });
    let overviewBackends = active.backends;
    if (overviewBackends) {
      let nextHc = overviewBackends.herdrCore;
      if (
        nextHc?.available &&
        (paneListing.succeededBackends === "all" || paneListing.succeededBackends.has("herdr-core"))
      ) {
        let remoteHcTerminals = 0;
        for (const pane of panes) {
          if (backendKindOfId(pane.pane_id) === "herdr-core" && remoteHostOf(pane.pane_id) !== null) {
            remoteHcTerminals += 1;
          }
        }
        nextHc = { ...nextHc, remoteTerminals: remoteHcTerminals };
      }
      if (nextHc !== overviewBackends.herdrCore) {
        overviewBackends = {
          ...overviewBackends,
          ...(nextHc ? { herdrCore: nextHc } : {}),
        };
      }
    }
    return { piEnabled, enabledHarnesses, connection: { status: "connected" as const, version: active.version }, companion, companions, paseoUsageGuard, ...(overviewBackends ? { backends: overviewBackends } : {}), ...(defaultLaunchBackend ? { defaultLaunchBackend } : {}), workspaces: out, chatError, serverNow: new Date(now()).toISOString(), ...(deps.statePollMs ? { statePollMs: deps.statePollMs } : {}) };
  } catch (error) {
    return unavailable(error, active.backends);
  }
}

export function registerOverviewRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  server.handle(muxOverviewRpc, async ({ noAutoStart }, context) =>
    buildOverviewSnapshot(ctx, {
      paseo: context.paseo,
      mayReload: mayReloadChats(context),
      noAutoStart: Boolean(noAutoStart),
      renewPollLease: !noAutoStart,
      lastRequiresAttention: ctx.lastRequiresAttention,
    }),
  );
}

export function registerRexStatusRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, home } = ctx;
  server.handle(muxRexStatusRpc, async () => {
    const { rexBin } = await deps.readSettings();
    return probeRexBinaryStatus({
      env: deps.env,
      home: home(),
      rexBin,
      ...(deps.findRex ? { findRex: deps.findRex } : {}),
    });
  });
}

export function registerUsageGuardDisableRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, hostContext, now, notifyOverviewDirty } = ctx;
  server.handle(muxUsageGuardDisableRpc, async () => {
    const result = deps.disablePaseoUsageGuard
      ? await deps.disablePaseoUsageGuard()
      : await disablePaseoUsagePolling({ ...hostContext(), now });
    if (result.status === "updated" || result.status === "already_disabled") {
      notifyOverviewDirty();
    }
    return result;
  });
}

const SESSION_HOOK_QUERY_TIMEOUT_MS = 2500;

async function resolveOptionalClient(
  source: PaneBackendClient | (() => Promise<PaneBackendClient | null> | PaneBackendClient | null) | undefined,
): Promise<PaneBackendClient | null> {
  if (!source) return null;
  try {
    return typeof source === "function" ? await source() : source;
  } catch {
    return null;
  }
}

async function queryOfflineIntegrations(
  deps: ManagementContext["deps"],
  backendMode: BackendMode | undefined,
): Promise<IntegrationInfo[] | null> {
  if (deps.backend) return null;
  const effectiveMode: BackendMode = backendMode ?? "auto";
  const useHerdrCore = effectiveMode === "auto" || effectiveMode === "herdr-core";
  const useRex = effectiveMode === "auto" || effectiveMode === "rex";
  const useTmux = effectiveMode === "auto" || effectiveMode === "tmux";
  const clients = (
    await Promise.all([
      useHerdrCore ? resolveOptionalClient(deps.herdrCoreClient) : Promise.resolve(null),
      useRex ? resolveOptionalClient(deps.rexClient) : Promise.resolve(null),
      useTmux ? resolveOptionalClient(deps.tmuxClient) : Promise.resolve(null),
    ])
  ).filter((client): client is PaneBackendClient => client !== null);
  if (clients.length === 0) return null;
  const settled = await Promise.allSettled(
    clients.map((client) =>
      withDeadline(
        client
          .integrationList({ signal: AbortSignal.timeout(SESSION_HOOK_QUERY_TIMEOUT_MS) })
          .then((raw) => IntegrationListResultSchema.parse(raw).integrations)
          .catch(() => null),
        SESSION_HOOK_QUERY_TIMEOUT_MS,
      ),
    ),
  );
  const lists: IntegrationInfo[][] = [];
  for (const res of settled) {
    if (res.status === "fulfilled" && res.value !== null) {
      lists.push(res.value);
    }
  }
  return lists.length > 0 ? mergeIntegrations(lists) : null;
}

export function registerDiagnosticsRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, resolver, home, enabledMap, finishedUnseen, statePoll, paneSeenCache, probes } = ctx;
  server.handle(muxDiagnosticsRpc, async (_input, { paseo }) => {
    await finishedUnseen.load();
    const { piEnabled, backendMode, defaultLaunchBackend, herdrCoreSocketPath, rexBin, enabled: enabledFor } = await deps.readSettings();
    const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
    const hookAdapters = deps.harnesses.filter((adapter) => enabled(adapter.id) && adapter.muxIntegration !== null);
    const cliVersionsPromise = probes.readCliVersions(rexBin, enabled);
    const [{ companion, companions }, paseoUsageGuard] = await Promise.all([probes.readCompanions(), probes.readUsageGuard()]);
    let backend: DiagnosticsInput["backend"] = { connected: false, version: null, error: null };
    let backends: BackendsHealth | undefined;
    let agents: DiagnosticsInput["agents"] = [];
    let integrationsPromise: Promise<IntegrationInfo[] | null> | null = null;
    try {
      const active = await ctx.backend.resolve(backendMode, {
        recheckUnavailable: true,
        intent: { defaultLaunchBackend, herdrCoreSocketPath, rexBin },
      });
      backends = active.backends;
      backend = { connected: true, version: active.version, error: null };
      if (hookAdapters.length > 0) {
        integrationsPromise = withDeadline(
          active
            .req("integration.list", {}, { signal: AbortSignal.timeout(SESSION_HOOK_QUERY_TIMEOUT_MS) })
            .then((r) => IntegrationListResultSchema.parse(r).integrations)
            .catch(() => null),
          SESSION_HOOK_QUERY_TIMEOUT_MS,
        );
      }
      const listed = await listPaneTargets(active.req);
      const chats = await muxChats(paseo, deps.harnesses).catch((): MuxChat[] => []);
      const live = new Map(listed.map((agent): [string, AgentInfo] => [agent.terminal_id, agent]));
      const fetchedProcesses = await paneProcesses(chats, live, resolver, active.req);
      const reconciled = reconcileChats(chats, live, resolver, fetchedProcesses, { openSessions: deps.openSessions });
      const processCache = new Map<string, Promise<PaneProcessInfo | null>>();
      const [inputReady, blockingSubprocesses] = await Promise.all([
        probes.readInputReady(active.req, listed, reconciled, enabled, processCache, active.capabilities),
        probes.readBlockingSubprocesses(active.req, listed, fetchedProcesses, processCache),
        Promise.all(
          listed.map((agent) =>
            fetchedProcesses.has(agent.terminal_id)
              ? Promise.resolve(fetchedProcesses.get(agent.terminal_id) ?? null)
              : fetchCachedPaneProcess(active.req, agent.pane_id, processCache),
          ),
        ),
      ]);
      const cachedProcesses = new Map(
        await Promise.all(
          [...processCache.entries()].map(
            async ([paneId, pending]): Promise<[string, PaneProcessInfo | null]> => [paneId, await pending],
          ),
        ),
      );
      agents = listed.map((agent) => {
        const mode = inputReady.get(agent.terminal_id) ?? null;
        const blockingSubprocess = blockingSubprocesses.get(agent.terminal_id);
        const proc = fetchedProcesses.get(agent.terminal_id) ?? cachedProcesses.get(agent.pane_id) ?? null;
        const sampledPid = sampleProcessPid(proc);
        const sampledTty = proc?.tty?.trim() || null;
        const sessionRefLayer = agent.agent
          ? resolveDiagnosticsSessionRefLayer(agent.pane_id, agent.agent_session)
          : undefined;
        const plain = !agent.agent;
        const status = plain ? "unknown" : agent.agent_status;
        const isFinishedUnseen =
          plain || (agent.agent_status !== "idle" && agent.agent_status !== "done")
            ? false
            : finishedUnseen.isUnseen(agent.terminal_id, sessionRefOf(agent), agent.agent ?? null);
        return {
          paneId: agent.pane_id,
          inputReady: mode === null ? null : mode === "companion",
          inputMode: mode,
          ...(blockingSubprocess ? { blockingSubprocess } : {}),
          agent: agent.agent ?? null,
          status,
          plain,
          finishedUnseen: isFinishedUnseen,
          ...(sampledPid !== null ? { pid: sampledPid } : {}),
          ...(sampledTty !== null ? { tty: sampledTty } : proc && proc.tty === null ? { tty: null } : {}),
          ...(sessionRefLayer !== undefined ? { sessionRefLayer } : {}),
        };
      });
    } catch (error) {
      const err = error as Error & { backends?: BackendsHealth };
      if (err?.backends) backends = err.backends;
      backend = { ...backend, error: errorMessage(error) };
    }
    let sessionHooks: Record<string, SessionHookStatus> | undefined;
    if (hookAdapters.length > 0) {
      const integrations = integrationsPromise
        ? await integrationsPromise
        : await queryOfflineIntegrations(deps, backendMode);
      sessionHooks = {};
      for (const adapter of hookAdapters) {
        const entry = integrations?.find((item) => item.target === adapter.muxIntegration);
        sessionHooks[adapter.id] = entry
          ? { state: entry.state, available: entry.available }
          : { state: "unknown", available: true };
      }
    }
    const cliVersions = await cliVersionsPromise;
    const agentBaselines: Record<string, string> = {};
    for (const adapter of deps.harnesses) {
      if (adapter.cliVersion?.verifiedBaseline) {
        agentBaselines[adapter.id] = adapter.cliVersion.verifiedBaseline;
      }
    }
    const hookDecisions = deps.readHookDecisionStats?.() ?? undefined;
    const unseenSummary = finishedUnseen.diagnosticsSummary();
    const liveObservability: ObservabilityLiveInput = {
      unseen: {
        pollerMode: statePoll.mode(),
        activeViewerLeases: unseenSummary.activeViewerLeases,
        activeSubscriptionLeases: unseenSummary.activeSubscriptionLeases,
        unseenCount: unseenSummary.unseenCount,
        negativeCacheSize: paneSeenCache.activeSize(),
      },
    };
    const observability = deps.readObservabilityDiagnostics?.(liveObservability) ?? undefined;
    return buildDiagnostics({
      pluginVersion: PLUGIN_VERSION,
      nodeVersion: process.version,
      piEnabled,
      enabledHarnesses: enabledMap(enabled),
      backend,
      companion,
      companions,
      ...(sessionHooks ? { sessionHooks } : {}),
      paseoUsageGuard,
      ...(backends ? { backends } : {}),
      ...(cliVersions ? { cliVersions } : {}),
      ...(Object.keys(agentBaselines).length > 0 ? { agentBaselines } : {}),
      ...(hookDecisions ? { hookDecisions } : {}),
      ...(observability ? { observability } : {}),
      agents,
      home: home(),
    });
  });
}
