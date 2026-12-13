import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { SESSION_HOOKS_RPC_NAME } from "./persisted-names.js";

/**
 * Shared Zod schemas and RPC contract for inspecting, installing, and removing optional session hooks.
 * Pure Zod definitions only: no Node built-ins and no server imports (`test/shared-bundle-purity.test.ts`).
 */

export const hookInstallStateSchema = z.enum(["installed", "not_installed", "outdated", "unsupported"]);
export type HookInstallState = z.infer<typeof hookInstallStateSchema>;

export const plannedHookFileSchema = z.object({
  path: z.string(),
  displayPath: z.string(),
  action: z.enum(["create", "update", "modify", "remove"]),
  target: z.string(),
});
export type PlannedHookFile = z.infer<typeof plannedHookFileSchema>;

export const hookSkippedEventSchema = z.object({
  eventKey: z.string(),
  minVersion: z.string(),
});
export type HookSkippedEvent = z.infer<typeof hookSkippedEventSchema>;

export const hookAgentStatusSchema = z.object({
  id: z.string(),
  targetId: z.string(),
  label: z.string(),
  state: hookInstallStateSchema,
  profileDir: z.string(),
  profileDirDisplay: z.string(),
  profileDirExists: z.boolean(),
  cliVersion: z.string().nullable(),
  minVersion: z.string().nullable(),
  unsupportedReason: z.string().nullable(),
  foreignConflict: z.boolean(),
  foreignFiles: z.array(z.string()),
  installFiles: z.array(plannedHookFileSchema),
  removeFiles: z.array(plannedHookFileSchema),
  skippedEvents: z.array(hookSkippedEventSchema),
  detail: z.string().nullable(),
});
export type HookAgentStatus = z.infer<typeof hookAgentStatusSchema>;

export const hookActionResultSchema = z.object({
  id: z.string(),
  targetId: z.string(),
  outcome: z.enum(["installed", "unchanged", "removed", "skipped", "error"]),
  message: z.string(),
  filesChanged: z.array(z.string()),
});
export type HookActionResult = z.infer<typeof hookActionResultSchema>;

export const muxHooksActionSchema = z.enum(["status", "install", "remove"]);
export type MuxHooksAction = z.infer<typeof muxHooksActionSchema>;

export const muxHooksInputSchema = z.object({
  action: muxHooksActionSchema,
  targets: z.array(z.string()).optional(),
});
export type MuxHooksInput = z.infer<typeof muxHooksInputSchema>;

export const muxHooksOutputSchema = z.object({
  ok: z.boolean(),
  action: muxHooksActionSchema,
  summary: z.string(),
  agents: z.array(hookAgentStatusSchema),
  installFiles: z.array(plannedHookFileSchema),
  removeFiles: z.array(plannedHookFileSchema),
  results: z.array(hookActionResultSchema),
  notices: z.array(z.string()),
});
export type MuxHooksOutput = z.infer<typeof muxHooksOutputSchema>;

/** Inspect, install, or remove optional lightweight session hooks managed by paseo-mux. */
export const muxHooksRpc = defineRpc({
  name: SESSION_HOOKS_RPC_NAME,
  input: muxHooksInputSchema,
  output: muxHooksOutputSchema,
});
