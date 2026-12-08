import { z } from "zod";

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
});

export type MuxAgentMetadata = z.infer<typeof muxAgentMetadataSchema>;

/**
 * Stable `config.options` key for binding a new Paseo agent to an existing backend pane:
 * `{ terminalId, paneId? }`.
 */
export { MUX_BIND_OPTION } from "./model.js";
