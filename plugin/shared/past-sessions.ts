import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const pastSessionSchema = z.object({
  /** The agent's own session id; sent back as the `muxResume` launch option. */
  id: z.string(),
  /** Title or first-prompt excerpt. User content: show it, never store or log it. */
  title: z.string().nullable(),
  updatedAt: z.string(),
  /** `unknown`: a running agent may have it open, so it can't be resumed either. */
  use: z.enum(["free", "running", "unknown"]),
  /** Why it can't be resumed; null when it can. */
  refusal: z.string().nullable(),
  /** The local pane that has it open, with its Paseo chat if there is one. */
  pane: z.object({ terminalId: z.string(), paneId: z.string(), cwd: z.string(), agentId: z.string().nullable() }).nullable(),
});
export type PastSessionRow = z.infer<typeof pastSessionSchema>;

/** Saved sessions of one agent (`mux-*` provider) in one folder of the daemon host, newest first. Reads local files only. */
export const muxPastSessionsRpc = defineRpc({
  name: "mux.sessions.list",
  input: z.object({ provider: z.string(), cwd: z.string() }),
  output: z.object({
    sessions: z.array(pastSessionSchema),
    /** Older sessions exist or may exist. */
    truncated: z.boolean(),
    /** Why this agent's sessions can't be resumed here; null when they can. */
    unavailable: z.string().nullable(),
  }),
});
export type PastSessionsResult = z.infer<typeof muxPastSessionsRpc.output>;
