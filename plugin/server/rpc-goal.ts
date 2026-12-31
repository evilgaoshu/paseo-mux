import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxGoalGetRpc } from "../shared/goal.js";
import type { OpenSessions } from "./bound-sessions.js";
import { callerCanReadChat, CHAT_ACCESS_REFUSAL } from "./rpc-support.js";

/** `mux.goal.get`: the goal's condition and last reason, only for a caller who can open the chat. */
export function registerGoalRpc(
  server: Pick<PluginServerContext, "handle">,
  openSessions: Pick<OpenSessions, "byAgentId"> | undefined,
  isStopped: () => boolean,
): void {
  server.handle(muxGoalGetRpc, async ({ agentId }, { paseo }) => {
    if (!(await callerCanReadChat(paseo, agentId))) throw new Error(CHAT_ACCESS_REFUSAL);
    if (isStopped()) return null;
    const session = openSessions?.byAgentId(agentId).find((candidate) => candidate.state.outcome === "active");
    return session?.goal.detail() ?? null;
  });
}
