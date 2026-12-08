import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";

export type AgentMetadataPatch = Parameters<ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>["setMetadata"]>[0];

/**
 * The slice of Paseo's `PaseoAgentHandle` used by session metadata mirroring and the approvals bridge.
 * `setMetadata` is optional so older hosts and minimal test fakes remain assignable.
 */
export interface PaseoAgentHandle {
  respondToPermission(options: { requestId: string; response: ProviderPermissionResponse }): Promise<void>;
  setMetadata?(patch: AgentMetadataPatch): Promise<void>;
}

/**
 * The slice of Paseo's `PaseoApi` the approvals bridge and session metadata mirror use. Structural so tests
 * can fake it and the real `PluginHookContext["paseo"]` is assignable.
 */
export interface PaseoSessionApi {
  agents: {
    ref(agentId: string): PaseoAgentHandle;
  };
}

/** Backwards-compatible alias kept for existing callers and tests. */
export type PermissionResponder = PaseoSessionApi;

/**
 * Holder for the Paseo API handle. Paseo hands one `PaseoApi` to every lifecycle hook and RPC handler of a plugin
 * (plugin-process.ts: created at initialize, closed at stop), so a handle captured in a hook stays usable after the
 * hook returns, until the plugin stops. Provider code has no other way to reach it.
 */
export class PaseoHost {
  paseo: PaseoSessionApi | null = null;
  capture(paseo: PaseoSessionApi): void { this.paseo = paseo; }
  get(): PaseoSessionApi | null { return this.paseo; }
}
