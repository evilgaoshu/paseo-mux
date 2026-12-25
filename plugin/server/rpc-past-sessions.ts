import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxPastSessionsRpc, type PastSessionRow, type PastSessionsResult } from "../shared/past-sessions.js";
import type { BackendRequestFn } from "./backend/pane-backend.js";
import type { AgentInfo } from "./backend/protocol.js";
import { listPaneTargets } from "./backend/targets.js";
import { expandHome } from "./folders.js";
import { listPastSessions, paneOfSession, resumeRefusal, type PastSessionDeps } from "./past-sessions.js";
import { muxChats, paneProcesses, reconcileChats } from "./rpc-chats.js";
import type { ManagementContext } from "./rpc-context.js";

/** `mux.sessions.list`: titles go to the picker only, so nothing here is logged. */
export function registerPastSessionsRpc(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext, processes: PastSessionDeps = {}): void {
  const { deps, resolver, check, home, hostContext } = ctx;
  server.handle(muxPastSessionsRpc, async ({ provider, cwd }, { paseo }): Promise<PastSessionsResult> => {
    const adapter = deps.harnesses.find((candidate) => `mux-${candidate.id}` === provider);
    const none = (unavailable: string): PastSessionsResult => ({ sessions: [], truncated: false, unavailable });
    if (!adapter?.launch || !adapter.resumeArgs || !adapter.pastSessions) return none("This agent's sessions can't be resumed from here.");
    const { backendMode, enabled } = await deps.readSettings();
    if (!(enabled?.(adapter.id) ?? true)) throw new Error(`${adapter.label} is turned off in the Mux plugin settings`);
    const folder = await check(expandHome(cwd.trim(), home()));
    const host = hostContext();
    const unavailable = await adapter.pastSessions.unavailableReason?.(host);
    if (unavailable) return none(unavailable);

    const { sessions, truncated, use } = await listPastSessions(adapter, folder, { host, ...processes });
    if (sessions.length === 0) return { sessions: [], truncated, unavailable: null };

    // Panes only add a shortcut to the open chat. Without them the sessions are still judged by the live processes.
    let agents: AgentInfo[] = [];
    let req: BackendRequestFn | null = null;
    try {
      req = (await ctx.backend.resolve(backendMode)).req;
      agents = await listPaneTargets(req);
    } catch {
      agents = [];
    }
    const panes = new Map(sessions.map((session) => [session.id, paneOfSession(adapter, session, agents)]));
    const chatOf = new Map<string, string>();
    if (req && [...panes.values()].some(Boolean)) {
      try {
        const live = new Map(agents.map((agent): [string, AgentInfo] => [agent.terminal_id, agent]));
        const chats = await muxChats(paseo, deps.harnesses);
        const reconciled = reconcileChats(chats, live, resolver, await paneProcesses(chats, live, resolver, req), { openSessions: deps.openSessions });
        for (const [terminalId, { owner }] of reconciled) chatOf.set(terminalId, owner.agentId);
      } catch {
        // The client then opens the pane as a new chat, which takes over from an old one.
      }
    }
    return {
      truncated,
      unavailable: null,
      sessions: sessions.map((session): PastSessionRow => {
        const pane = panes.get(session.id) ?? null;
        const state = pane ? ({ state: "running", pid: null } as const) : use.get(session.id)!;
        return {
          id: session.id,
          title: session.title,
          updatedAt: new Date(session.updatedAtMs).toISOString(),
          use: state.state,
          refusal: resumeRefusal(adapter, state),
          pane: pane && {
            terminalId: pane.terminal_id,
            paneId: pane.pane_id,
            cwd: pane.cwd ?? pane.foreground_cwd ?? folder,
            agentId: chatOf.get(pane.terminal_id) ?? null,
          },
        };
      }),
    };
  });
}
