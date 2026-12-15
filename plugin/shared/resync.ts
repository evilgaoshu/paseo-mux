import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CHAT_RESYNC_RPC_NAME } from "./persisted-names.js";

export const ChatResyncStatusSchema = z.enum(["idle", "busy", "unknown", "disconnected", "readonly", "stopped"]);
export type ChatResyncStatus = z.infer<typeof ChatResyncStatusSchema>;

/** Resynchronize an already-connected Mux chat's live turn and error status with the backend and transcript. */
export const muxChatResyncRpc = defineRpc({
  name: CHAT_RESYNC_RPC_NAME,
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({
    synced: z.boolean(),
    status: ChatResyncStatusSchema,
    reason: z.string().optional(),
    errorCleared: z.boolean().optional(),
  }),
});
