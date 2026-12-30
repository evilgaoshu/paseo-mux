import { basename, isAbsolute } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxAgentRestartRpc, muxDuplicatesArchiveRpc, muxFoldersSuggestRpc, muxPaneCloseRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc, type FolderSuggestion } from "../shared/rpc.js";
import type { BackendMode, LaunchBackend } from "../shared/settings.js";
import { sessionMatcher } from "./binding.js";
import { expandHome, suggestFolders } from "./folders.js";
import { remoteHostOf } from "../shared/remote.js";
import { RestartError, restartAgent } from "./restart.js";
import { paneClaims } from "./pane-claims.js";
import { holdSession } from "./past-sessions.js";
import { verifyPaneCloseIdentity } from "./pane-close-verify.js";
import { backendKindOfBackendId } from "./backend/composite.js";
import { processInstanceId, type ProcessIdentityReadOptions } from "./backend/process-instance.js";
import { listPaneTargets } from "./backend/targets.js";
import { BackendError } from "./backend/types.js";
import {
  type AgentInfo,
  AgentListResultSchema,
  type PaneProcessIdentityResult,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  PaneListResultSchema,
  TabCreatedResultSchema,
  WorkspaceCreatedResultSchema,
} from "./backend/protocol.js";
import { muxChats, ownerAdapter, paneProcesses, reconcileChats, type MuxChat } from "./rpc-chats.js";
import type { ManagementContext } from "./rpc-context.js";
import { errorMessage } from "./rpc-support.js";

// Only folders the backend/tmux already uses are offered as known: Paseo's own workspaces are not the backend's and never leak in here.
export function registerFoldersSuggestRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, home } = ctx;
  /** Folders the configured backends' workspaces and agents are in; empty when unavailable. */
  const muxFolders = async (): Promise<string[]> => {
    try {
      const { backendMode } = await deps.readSettings();
      const { req } = await ctx.backend.resolve(backendMode);
      const [agents, panes] = await Promise.all([
        listPaneTargets(req).then((listed) => listed.map((a) => a.cwd ?? a.foreground_cwd)),
        req("pane.list", {}).then((r) => PaneListResultSchema.parse(r).panes.map((p) => p.cwd ?? p.foreground_cwd)),
      ]);
      return [...agents, ...panes].filter((cwd): cwd is string => typeof cwd === "string" && isAbsolute(cwd));
    } catch {
      return [];
    }
  };

  server.handle(muxFoldersSuggestRpc, async ({ query }) => {
    const known: FolderSuggestion[] = (await muxFolders()).map((path) => ({ path, source: "backend" as const }));
    return suggestFolders(query, home(), known);
  });
}

export function registerDuplicatesArchiveRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, resolver } = ctx;
  server.handle(muxDuplicatesArchiveRpc, async ({ terminalId, paneId, ownerId, ids }, { paseo }) => {
    const { backendMode } = await deps.readSettings();
    // A button tap must not spawn the backend: an unreachable backend fails the call with its real reason.
    const active = await ctx.backend.resolve(backendMode, { recheckUnavailable: true });
    const agents = await listPaneTargets(active.req);
    let chats: MuxChat[];
    try { chats = await muxChats(paseo, deps.harnesses); }
    catch (error) { throw new Error(`Paseo's chat list is unavailable (${errorMessage(error)}), so the chats can't be checked.`); }
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const reconciled = reconcileChats(chats, live, resolver, await paneProcesses(chats, live, resolver, active.req), { openSessions: deps.openSessions });
    if (live.get(terminalId)?.pane_id !== paneId) return { skip: "agent-gone" as const, archived: [], failures: [] };
    const bound = reconciled.get(terminalId);
    if (bound?.owner.agentId !== ownerId) return { skip: "owner-changed" as const, archived: [], failures: [] };
    const stillDuplicates = new Set(bound.duplicates.map((chat) => chat.agentId));
    // Defence in depth: the owner is never a duplicate, whatever the chat list looked like.
    const wanted = [...new Set(ids)].filter((id) => id !== ownerId && stillDuplicates.has(id));
    if (wanted.length === 0) return { skip: "none-left" as const, archived: [], failures: [] };
    // `async` turns a synchronous throw from ref()/archive() into that id's failure instead of rejecting the whole call.
    const results = await Promise.allSettled(wanted.map(async (id) => paseo.agents.ref(id).archive()));
    const archived = wanted.filter((_id, index) => results[index]!.status === "fulfilled");
    if (archived.length > 0) ctx.notifyOverviewDirty();
    return {
      skip: null,
      archived,
      failures: results.flatMap((result, index) => (result.status === "rejected" ? [{ id: wanted[index]!, error: errorMessage(result.reason) }] : [])),
    };
  });
}

export function registerAgentRestartRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, resolver } = ctx;
  const restartInFlight = new Map<string, Promise<{ pid: number }>>();
  server.handle(muxAgentRestartRpc, async ({ terminalId, paneId }, { paseo }) => {
    const remoteHost = remoteHostOf(terminalId) ?? remoteHostOf(paneId);
    if (remoteHost) {
      throw new RestartError(`Agents on remote host ${remoteHost} can't be restarted from this Paseo daemon.`);
    }
    if (restartInFlight.has(terminalId)) {
      throw new RestartError("A restart is already in progress for this agent.");
    }
    const run = Promise.resolve().then(async (): Promise<{ pid: number }> => {
      const { backendMode, enabled: enabledFor } = await deps.readSettings();
      const active = await ctx.backend.resolve(backendMode, { recheckUnavailable: true });
      const agents = await listPaneTargets(active.req);
      const agent = agents.find((candidate) => candidate.terminal_id === terminalId);
      if (!agent) throw new Error("The agent is no longer running in its terminal.");
      const liveRemoteHost = remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id);
      if (liveRemoteHost) {
        throw new RestartError(`Agents on remote host ${liveRemoteHost} can't be restarted from this Paseo daemon.`);
      }
      let restartIdentity: PaneProcessIdentityResult | null = null;
      try {
        const raw = await active.req("pane.process_identity", { pane_id: agent.pane_id });
        const parsed = PaneProcessIdentityResultSchema.safeParse(raw);
        if (parsed.success) restartIdentity = parsed.data;
      } catch (error) {
        // A backend without the identity contract falls back to the prefix check above; anything else aborts the restart.
        if (!(error instanceof BackendError && error.code === "unknown_method")) throw error;
      }
      if (restartIdentity && (restartIdentity.remote || restartIdentity.host !== null)) {
        throw new RestartError(`Agents on remote host ${restartIdentity.host ?? "unknown"} can't be restarted from this Paseo daemon.`);
      }
      // Same routing as the overview row: the owner chat's adapter if one exists, else new-work routing.
      // Without the chat list the owner is unknown and `select` could pick a different adapter than the
      // overview offered, so a failed listing refuses the restart instead of guessing.
      let chats: MuxChat[];
      try { chats = await muxChats(paseo, deps.harnesses); }
      catch (error) { throw new Error(`Can't restart this agent: Paseo's chat list is unavailable (${errorMessage(error)}), so the adapter that owns it is unknown. Try again.`); }
      const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
      const reconciled = reconcileChats(chats, live, resolver, await paneProcesses(chats, live, resolver, active.req), { openSessions: deps.openSessions });
      const adapter = ownerAdapter(reconciled, agent, resolver);
      if (!adapter) throw new Error("The agent is no longer running in its terminal.");
      // The overview hides a disabled adapter's restart; a stale row or a direct call must not bypass that.
      if (!(enabledFor?.(adapter.id) ?? true)) throw new Error(`${adapter.label} is turned off in the Mux plugin settings`);
      // An open chat on this agent stays read-only; the client binds a fresh chat and archives the old one.
      // Freeze the old session synchronously on confirmed replacement PID so the client's immediate
      // rebind does not race against the old session's 2s reconcile poll.
      // Between stopping and starting it no process has the session open, so keep `+ New` from resuming it then.
      const release = agent.agent_session ? holdSession(adapter, agent.agent_session) : null;
      const restarted = await (deps.restart ?? restartAgent)(
        { request: active.req, ...(active.capabilities ? { capabilities: active.capabilities } : {}) },
        adapter,
        { terminalId, paneId },
      ).catch((error: unknown) => {
        release?.(true);
        throw error;
      });
      release?.();
      paneClaims.freezeRestarted(terminalId, restarted.pid);
      return restarted;
    });
    restartInFlight.set(terminalId, run);
    try {
      const restarted = await run;
      ctx.notifyOverviewDirty();
      return restarted;
    } finally {
      if (restartInFlight.get(terminalId) === run) restartInFlight.delete(terminalId);
    }
  });
}

export function registerWorkspaceCreateRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, check, home, attach } = ctx;
  server.handle(muxWorkspaceCreateRpc, async ({ cwd, label, backend }) => {
    const real = await check(expandHome(cwd.trim(), home()));
    const { backendMode, defaultLaunchBackend } = await deps.readSettings();
    const effectiveMode: BackendMode = backendMode ?? "auto";
    const effectiveBackend: LaunchBackend =
      backend ?? (effectiveMode === "auto" ? (defaultLaunchBackend ?? "auto") : "auto");
    const targetBackend = effectiveBackend === "auto" ? undefined : effectiveBackend;
    const active = await ctx.backend.resolve(backendMode, { recheckUnavailable: true });
    const name = label || basename(real) || real;
    const created = WorkspaceCreatedResultSchema.parse(
      await active.req("workspace.create", {
        cwd: real,
        label: name,
        focus: false,
        ...(targetBackend ? { backend: targetBackend } : {}),
      }),
    );
    const attachSpec = await attach.terminalAttachFor(
      created.root_pane.terminal_id,
      { workspaceId: created.workspace.workspace_id, tabId: created.tab.tab_id },
      active.capabilities?.(created.root_pane.pane_id),
    );
    ctx.notifyOverviewDirty();
    return {
      workspaceId: created.workspace.workspace_id, label: name, cwd: real,
      paneId: created.root_pane.pane_id, terminalId: created.root_pane.terminal_id,
      attach: attachSpec,
    };
  });
}

export function registerPaneCreateRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, attach } = ctx;
  server.handle(muxPaneCreateRpc, async ({ workspaceId }) => {
    const { backendMode } = await deps.readSettings();
    const active = await ctx.backend.resolve(backendMode, { recheckUnavailable: true });
    // One new tab with one shell pane; no program is started in it. Without `cwd` the backend roots it in the workspace.
    const created = TabCreatedResultSchema.parse(await active.req("tab.create", { workspace_id: workspaceId, focus: false }));
    const attachSpec = await attach.terminalAttachFor(
      created.root_pane.terminal_id,
      { workspaceId: created.tab.workspace_id, tabId: created.tab.tab_id },
      active.capabilities?.(created.root_pane.pane_id),
    );
    ctx.notifyOverviewDirty();
    return {
      workspaceId: created.tab.workspace_id,
      tabId: created.tab.tab_id,
      paneId: created.root_pane.pane_id,
      terminalId: created.root_pane.terminal_id,
      cwd: created.root_pane.cwd ?? created.root_pane.foreground_cwd ?? null,
      attach: attachSpec,
    };
  });
}

export function registerPaneCloseRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, finishedUnseen } = ctx;
  server.handle(muxPaneCloseRpc, async ({ terminalId, paneId, archiveChat, expected, confirmUnverified }, { paseo }) => {
    // Step 0: Reject mismatched local/remote terminal & pane IDs immediately before touching any backend or local OS.
    const terminalRemoteHost = remoteHostOf(terminalId);
    const paneRemoteHost = remoteHostOf(paneId);
    if (terminalRemoteHost !== paneRemoteHost) {
      ctx.notifyOverviewDirty();
      return {
        closed: false,
        status: "changed" as const,
        reason: "This pane no longer matches the selected terminal; nothing was closed.",
        archived: [],
        archiveFailures: [],
      };
    }
    const remoteHost = terminalRemoteHost;

    const paneBackend = backendKindOfBackendId(paneId);
    const terminalBackend = backendKindOfBackendId(terminalId);
    if (paneBackend !== null && terminalBackend !== null && paneBackend !== terminalBackend) {
      ctx.notifyOverviewDirty();
      return {
        closed: false,
        status: "changed" as const,
        reason: "This pane no longer matches the selected terminal; nothing was closed.",
        archived: [],
        archiveFailures: [],
      };
    }
    const targetBackend = paneBackend ?? terminalBackend ?? undefined;

    const { backendMode } = await deps.readSettings();
    const active = await ctx.backend.resolve(backendMode, { recheckUnavailable: true });

    // Steps 1-3 (read-only live probes): run independent uncached lookups concurrently so multi-CLI backends
    // (notably Rex) coalesce structural listings into a single round-trip instead of 3-4 sequential waterfalls.
    // Results are still evaluated strictly in Step 1 -> Step 2 -> Step 3 order before any local OS probe or kill.
    const paneListPromise = active.req("pane.list", {
      fresh: true,
      pane_id: paneId,
      ...(targetBackend ? { backend: targetBackend } : {}),
    });
    const identityPromise = active.req("pane.process_identity", { pane_id: paneId });
    const agentListPromise = expected
      ? active.req("agent.list", { terminal_id: terminalId, pane_only: true })
      : null;
    const procInfoPromise = expected
      ? active.req("pane.process_info", { pane_id: paneId })
      : null;

    const [paneListSettled, identitySettled, agentSettled, procSettled] = await Promise.allSettled([
      paneListPromise,
      identityPromise,
      agentListPromise ?? Promise.resolve(null),
      procInfoPromise ?? Promise.resolve(null),
    ]);

    // Step 1: Always verify live `terminalId <-> paneId` mapping via uncached `pane.list({ fresh: true, pane_id })`.
    let paneMappingVerified = false;
    if (paneListSettled.status === "fulfilled") {
      try {
        const listed = PaneListResultSchema.parse(paneListSettled.value);
        const byPane = listed.panes.find((p) => p.pane_id === paneId);
        const byTerm = listed.panes.find((p) => p.terminal_id === terminalId);
        if (!byPane || byPane.terminal_id !== terminalId || (byTerm && byTerm.pane_id !== paneId)) {
          ctx.notifyOverviewDirty();
          return {
            closed: false,
            status: "changed" as const,
            reason: "This pane no longer matches the selected terminal; nothing was closed.",
            archived: [],
            archiveFailures: [],
          };
        }
        paneMappingVerified = true;
      } catch (error) {
        if (!confirmUnverified) {
          return {
            closed: false,
            status: "unverified" as const,
            reason: `Could not verify live pane identity before closing (${errorMessage(error)}).`,
            archived: [],
            archiveFailures: [],
          };
        }
      }
    } else if (!confirmUnverified) {
      return {
        closed: false,
        status: "unverified" as const,
        reason: `Could not verify live pane identity before closing (${errorMessage(paneListSettled.reason)}).`,
        archived: [],
        archiveFailures: [],
      };
    }

    // Step 2: Check remote host and read live process instance identity via `pane.process_identity` (never cached).
    let liveIdentity: PaneProcessIdentityResult | null = null;
    let liveIdentityError: string | null = null;
    if (identitySettled.status === "fulfilled") {
      const parsed = PaneProcessIdentityResultSchema.safeParse(identitySettled.value);
      if (parsed.success) {
        liveIdentity = parsed.data;
      } else {
        liveIdentityError = "Invalid pane.process_identity response";
      }
    } else {
      const error = identitySettled.reason;
      if (error instanceof BackendError && error.code === "unknown_method") {
        liveIdentityError = error.message;
      } else if (expected) {
        liveIdentityError = errorMessage(error);
      } else {
        // Legacy clients omitting `expected` cannot respond to an `unverified` second-confirmation prompt;
        // once live `pane.list` confirmed the local `terminalId <-> paneId` mapping and prefix checks passed,
        // only propagate fatal non-unavailable identity errors if needed, otherwise let `pane.close` proceed.
        liveIdentityError = errorMessage(error);
      }
    }
    if (!remoteHost && liveIdentity && (liveIdentity.remote || liveIdentity.host !== null)) {
      throw new Error(`Panes on remote host ${liveIdentity.host ?? "unknown"} can't be closed from this Paseo daemon.`);
    }
    if (remoteHost && liveIdentity && (!liveIdentity.remote || (liveIdentity.host !== null && liveIdentity.host !== remoteHost))) {
      ctx.notifyOverviewDirty();
      return {
        closed: false,
        status: "changed" as const,
        reason: "This pane no longer matches the expected remote host; nothing was closed.",
        archived: [],
        archiveFailures: [],
      };
    }

    // Step 3: When `expected` identity was supplied, verify live agent, process, and shell identity.
    let verifiedPid: number | undefined;
    if (expected) {
      let agentListOk = false;
      let liveAgents: AgentInfo[] = [];
      let agentListError: string | null = null;
      if (agentSettled.status === "fulfilled") {
        try {
          liveAgents = AgentListResultSchema.parse(agentSettled.value).agents;
          agentListOk = true;
        } catch (error) {
          agentListError = errorMessage(error);
        }
      } else {
        agentListError = errorMessage(agentSettled.reason);
      }
      const liveAgent =
        liveAgents.find((a) => a.pane_id === paneId || a.terminal_id === terminalId) ?? null;

      if (liveAgent && (liveAgent.pane_id !== paneId || liveAgent.terminal_id !== terminalId)) {
        ctx.notifyOverviewDirty();
        return {
          closed: false,
          status: "changed" as const,
          reason: "This pane no longer matches the selected terminal; nothing was closed.",
          archived: [],
          archiveFailures: [],
        };
      }

      const liveAgentRemoteHost = liveAgent ? (remoteHostOf(liveAgent.terminal_id) ?? remoteHostOf(liveAgent.pane_id)) : null;
      if (liveAgent && liveAgentRemoteHost !== remoteHost) {
        if (!remoteHost && liveAgentRemoteHost) {
          throw new Error(`Panes on remote host ${liveAgentRemoteHost} can't be closed from this Paseo daemon.`);
        }
        ctx.notifyOverviewDirty();
        return {
          closed: false,
          status: "changed" as const,
          reason: "This pane no longer matches the expected remote host; nothing was closed.",
          archived: [],
          archiveFailures: [],
        };
      }

      let rawProc: ReturnType<typeof PaneProcessInfoResultSchema.parse>["process_info"] | null = null;
      let procParseError: string | null = null;
      if (procSettled.status === "fulfilled") {
        try {
          rawProc = PaneProcessInfoResultSchema.parse(procSettled.value).process_info;
        } catch (error) {
          procParseError = errorMessage(error);
        }
      }
      const liveProcess = rawProc && rawProc.pane_id === paneId ? rawProc : null;
      const liveProcessError =
        procSettled.status === "rejected"
          ? errorMessage(procSettled.reason)
          : procParseError
            ? procParseError
            : rawProc && rawProc.pane_id !== paneId
              ? `Pane process info resolved to a different pane (${rawProc.pane_id})`
              : null;

      let liveShellInstanceId: string | null = null;
      const liveShellPid =
        liveProcess &&
        typeof liveProcess.shell_pid === "number" &&
        Number.isSafeInteger(liveProcess.shell_pid) &&
        liveProcess.shell_pid > 0
          ? liveProcess.shell_pid
          : null;
      if (!remoteHost && liveShellPid !== null) {
        if (liveIdentity && !liveIdentity.remote && liveIdentity.pid === liveShellPid && liveIdentity.instanceId) {
          liveShellInstanceId = liveIdentity.instanceId;
        } else {
          try {
            const readId =
              deps.readProcessInstanceId ??
              ((pid: number, opts?: ProcessIdentityReadOptions) => processInstanceId(pid, opts));
            const shellId = await readId(liveShellPid, { fresh: true });
            liveShellInstanceId = shellId?.trim() || null;
          } catch {
            liveShellInstanceId = null;
          }
        }
      }

      const verified = verifyPaneCloseIdentity({
        expected,
        agentListOk,
        agentListError,
        liveAgent,
        liveProcess,
        liveProcessError,
        liveIdentity,
        liveIdentityError,
        liveShellInstanceId,
        remoteHost,
        sameSession: sessionMatcher(deps.harnesses),
      });

      if (verified.outcome === "changed") {
        ctx.notifyOverviewDirty();
        return {
          closed: false,
          status: "changed" as const,
          reason: verified.reason,
          archived: [],
          archiveFailures: [],
        };
      }
      if (verified.outcome === "unverified") {
        if (!confirmUnverified) {
          return {
            closed: false,
            status: "unverified" as const,
            reason: verified.reason,
            archived: [],
            archiveFailures: [],
          };
        }
      } else {
        verifiedPid = verified.verifiedPid;
      }
    }

    // Step 4: Close pane (with backend live `expected_pid` re-check right before kill when verified).
    try {
      await active.req("pane.close", {
        pane_id: paneId,
        ...(verifiedPid !== undefined ? { expected_pid: verifiedPid } : {}),
      });
    } catch (error) {
      if (error instanceof BackendError && error.code === "process_changed") {
        ctx.notifyOverviewDirty();
        return {
          closed: false,
          status: "changed" as const,
          reason: "The process running in this pane changed before it could be closed.",
          archived: [],
          archiveFailures: [],
        };
      }
      if (error instanceof BackendError && error.code === "unavailable" && expected && !confirmUnverified) {
        return {
          closed: false,
          status: "unverified" as const,
          reason: errorMessage(error),
          archived: [],
          archiveFailures: [],
        };
      }
      throw error;
    }

    // Step 5: Clear unseen state, archive bound chats if requested and mapping was verified, notify overview.
    finishedUnseen.clearTerminal(terminalId);

    const archived: string[] = [];
    const archiveFailures: Array<{ id: string; error: string }> = [];
    try {
      if (archiveChat === true) {
        if (!paneMappingVerified) {
          archiveFailures.push({
            id: terminalId,
            error: "Skipped chat archive because the pane-to-terminal mapping could not be verified live.",
          });
          return { closed: true as const, archived, archiveFailures };
        }
        let chats: MuxChat[];
        try {
          chats = await muxChats(paseo, deps.harnesses);
        } catch (error) {
          archiveFailures.push({ id: terminalId, error: `Paseo's chat list is unavailable (${errorMessage(error)})` });
          return { closed: true as const, archived, archiveFailures };
        }
        const ids = [...new Set(chats.filter((chat) => chat.terminalId === terminalId).map((chat) => chat.agentId))];
        if (ids.length > 0) {
          // `async` turns a synchronous throw from ref()/archive() into that id's failure instead of rejecting the whole call.
          const results = await Promise.allSettled(ids.map(async (id) => paseo.agents.ref(id).archive()));
          for (let i = 0; i < ids.length; i++) {
            const res = results[i]!;
            if (res.status === "fulfilled") {
              archived.push(ids[i]!);
            } else {
              archiveFailures.push({ id: ids[i]!, error: errorMessage(res.reason) });
            }
          }
        }
      }
      return { closed: true as const, archived, archiveFailures };
    } finally {
      ctx.notifyOverviewDirty();
    }
  });
}
