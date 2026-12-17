import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CHAT_CLOSE_PANEL_RPC_NAME } from "./persisted-names.js";

export const TerminalOverlayStateSchema = z.enum(["closed", "open", "unknown"]);
export type TerminalOverlayStateWire = z.infer<typeof TerminalOverlayStateSchema>;

export const ChatClosePanelResultKindSchema = z.enum([
  "closed",
  "still_open",
  "not_open",
  "refused",
  "unknown",
]);
export type ChatClosePanelResultKind = z.infer<typeof ChatClosePanelResultKindSchema>;

export const ChatClosePanelOutputSchema = z.object({
  result: ChatClosePanelResultKindSchema,
  reason: z.string().optional(),
});
export type ChatClosePanelOutput = z.infer<typeof ChatClosePanelOutputSchema>;

/** Send one guarded Esc to close an interactive panel/overlay open in a connected Mux chat's terminal. */
export const muxChatClosePanelRpc = defineRpc({
  name: CHAT_CLOSE_PANEL_RPC_NAME,
  input: z.object({ agentId: z.string().min(1) }),
  output: ChatClosePanelOutputSchema,
});
