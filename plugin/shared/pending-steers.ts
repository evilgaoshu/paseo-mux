import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Maximum character length for a pending steer preview sent over the wire. */
export const PENDING_STEER_TEXT_MAX_CHARS = 500;

export const pendingSteerItemSchema = z.object({
  id: z.string(),
  text: z.string().max(PENDING_STEER_TEXT_MAX_CHARS),
  /** ISO-8601 timestamp recorded when the steer was accepted by the harness. */
  queuedAt: z.string(),
});

export const pendingSteersSnapshotSchema = z.object({
  agentId: z.string(),
  /** Harness adapter id (e.g. "pi", "claude", "codex", "agy"), or null when unknown/empty. */
  harness: z.string().nullable(),
  /** Human-readable harness label (e.g. "Pi", "Claude Code", "Codex", "Antigravity"), or null. */
  harnessLabel: z.string().nullable(),
  items: z.array(pendingSteerItemSchema),
  /** Optional terminal shortcut hint for editing queued messages (e.g. Pi's Option+Up), or null. */
  terminalEditHint: z.string().nullable(),
  /** The chat can ask its terminal to send the queue now. Absent (older server) means it cannot. */
  canSendNow: z.boolean().optional(),
});
export type PendingSteersSnapshot = z.infer<typeof pendingSteersSnapshotSchema>;

export function emptyPendingSteersSnapshot(agentId: string): PendingSteersSnapshot {
  return {
    agentId,
    harness: null,
    harnessLabel: null,
    items: [],
    terminalEditHint: null,
  };
}

export function formatPendingSteerWireText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= PENDING_STEER_TEXT_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, PENDING_STEER_TEXT_MAX_CHARS - 1)}…`;
}

export const muxPendingSteersRpc = defineRpc({
  name: "mux.steers.get",
  input: z.object({ agentId: z.string() }),
  output: pendingSteersSnapshotSchema,
});

export const muxPendingSteersSub = defineSubscription({
  name: "mux.steers.subscribe",
  input: z.object({ agentId: z.string() }),
  event: pendingSteersSnapshotSchema,
});

export const sendNowResultSchema = z.object({
  /** `refused`: no key was sent. `uncertain`: a key may have been sent, so check the terminal. */
  result: z.enum(["sent", "refused", "uncertain"]),
  /** Why, for `refused` and `uncertain`. Never contains message text. */
  reason: z.string().optional(),
});
export type SendNowResult = z.infer<typeof sendNowResultSchema>;

export const muxSteersSendNowRpc = defineRpc({
  name: "mux.steers.send-now",
  input: z.object({ agentId: z.string() }),
  output: sendNowResultSchema,
});
