import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CHAT_CURRENT_OPEN_RPC_NAME, CHAT_CURRENT_RPC_NAME } from "./persisted-names.js";

/**
 * Why a read-only chat has no current chat to continue in:
 * - `not_readonly`: the chat isn't frozen, so there is nothing to continue from.
 * - `unavailable`: the pane is gone, is another pane, or runs nothing a new chat could be attached to.
 * - `unknown`: a read failed or was inconclusive. It says nothing about the pane.
 * - `stopped`: the plugin is shutting down.
 */
export const CurrentChatRefusalSchema = z.enum(["not_readonly", "unavailable", "unknown", "stopped"]);
export type CurrentChatRefusal = z.infer<typeof CurrentChatRefusalSchema>;

/** Read-only probe: does the pane of this read-only chat still run an agent the user could continue with? */
export const muxChatCurrentRpc = defineRpc({
  name: CHAT_CURRENT_RPC_NAME,
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({
    /** Label of the agent running in the pane now; null when there is nothing to offer. */
    harness: z.string().nullable(),
    reason: CurrentChatRefusalSchema.nullable(),
  }),
});
export type CurrentChatOutput = z.infer<typeof muxChatCurrentRpc.output>;

/**
 * Open the chat of the agent running in this read-only chat's pane now. The server resolves the pane again and never
 * takes a target from the client. It writes nothing to the terminal and leaves the read-only chat as it is.
 */
export const muxChatCurrentOpenRpc = defineRpc({
  name: CHAT_CURRENT_OPEN_RPC_NAME,
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({
    /** The live chat to show: the one already on that agent, else a newly attached one. */
    agentId: z.string().nullable(),
    reason: CurrentChatRefusalSchema.nullable(),
  }),
});
export type CurrentChatOpenOutput = z.infer<typeof muxChatCurrentOpenRpc.output>;
