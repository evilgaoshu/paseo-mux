import { z } from "zod";
import { goalStatusSchema } from "./goal.js";

/**
 * External contracts this plugin exposes to Paseo orchestrators and other plugins:
 *
 * - `agent.metadata[MUX_METADATA_KEY]` (`MuxAgentMetadata`): binding metadata mirrored onto each mux-backed
 *   Paseo agent so orchestrators can identify the backing terminal/pane/workspace/harness without poking
 *   plugin internals. Reflects the last state observed by this plugin, not live process liveness.
 * - `MUX_BIND_OPTION`: `config.options` key used when creating a Paseo agent bound to an existing mux pane.
 *
 * Treat these names, versions, field sets, and enum values as stable API; breaking changes need a version bump
 * or migration. `test/contracts.test.ts` locks this shape in place.
 */

/** Top-level key under `agent.metadata` owned by paseo-mux. */
export const MUX_METADATA_KEY = "mux";

/** Schema version stored in `agent.metadata.mux.version`. */
export const MUX_METADATA_VERSION = 1;

/** Schema of the object stored under `agent.metadata.mux`. */
export const muxAgentMetadataSchema = z.object({
  version: z.literal(MUX_METADATA_VERSION),
  backend: z.enum(["herdr-core", "rex", "tmux"]),
  terminalId: z.string(),
  paneId: z.string().nullable(),
  /** Mux backend workspace id (NOT Paseo's `workspaceId`). */
  workspaceId: z.string().nullable(),
  harness: z.string(),
  outcome: z.enum(["active", "readonly"]),
  sessionRef: z.object({ kind: z.string(), value: z.string() }).nullable(),
  /**
   * Optional: whether this validated session can live-switch model from Paseo
   * (`true` only when active on an adapter implementing live model configure with a non-degraded local control channel;
   * `false` for terminal-only adapters, degraded fallback, remote panes, or readonly chats;
   * omitted by older servers).
   */
  canConfigureModel: z.boolean().optional(),
  /**
   * Optional: whether this validated session can live-switch thinking/effort level from Paseo
   * (`true` only when active on an adapter implementing live thinking configure with a non-degraded local control channel;
   * `false` for model-only or terminal-only adapters, degraded fallback, remote panes, or readonly chats;
   * omitted by older servers).
   */
  canConfigureThinking: z.boolean().optional(),
  /**
   * Optional: non-blocking interactive terminal panel/overlay state observed by this session
   * (`"open"` when a panel/modal is detected, `"unknown"` when the screen could not be verified,
   * `"closed"` when clear or readonly; omitted by older servers).
   */
  terminalOverlay: z.enum(["closed", "open", "unknown"]).optional(),
  /**
   * Optional: background shells the adapter read from the live terminal footer (`null` = unknown, never 0 by default;
   * omitted when the adapter cannot read it or by older servers). Display-only integer.
   */
  backgroundShellCount: z.number().int().min(0).nullable().optional(),
  /** Optional: total of mixed background tasks when the footer names only that; same `null` and omission rules. */
  backgroundTaskCount: z.number().int().min(0).nullable().optional(),
  /**
   * Optional: the status of the agent's goal (`/goal`), `null` when none is known; omitted for agents without goal
   * support and by older servers. The status only, never the condition or the reason.
   */
  goalStatus: goalStatusSchema.nullable().optional(),
});

export type MuxAgentMetadata = z.infer<typeof muxAgentMetadataSchema>;

/**
 * Stable `config.options` key for binding a new Paseo agent to an existing backend pane:
 * `{ terminalId, paneId? }`.
 */
export { MUX_BIND_OPTION } from "./model.js";
