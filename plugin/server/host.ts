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
  refresh?(requestId?: string): Promise<{ agent: { id: string; archivedAt?: string | null } } | null>;
}

/**
 * The slice of Paseo's `PaseoApi` the approvals bridge, session metadata mirror, and origin-pane reuse checks use.
 * Structural so tests can fake it and the real `PluginHookContext["paseo"]` is assignable.
 */
export interface PaseoSessionApi {
  agents: {
    ref(agentId: string): PaseoAgentHandle;
    list?: PluginHandlerContext["paseo"]["agents"]["list"];
  };
}

const MAX_REMEMBERED_ARCHIVED_AGENTS = 512;

/**
 * Holder for the Paseo API handle and recently observed agent archive events. Paseo hands one `PaseoApi` to every
 * lifecycle hook and RPC handler of a plugin (plugin-process.ts: created at initialize, closed at stop), so a handle
 * captured in a hook stays usable after the hook returns, until the plugin stops (`dispose()` clears it so in-flight
 * best-effort callers can distinguish our own shutdown from an unexpected runtime disconnect). Provider code has no
 * other way to reach it.
 */
export class PaseoHost {
  paseo: PaseoSessionApi | null = null;
  private disposed = false;
  private readonly archivedIds = new Set<string>();

  capture(paseo: PaseoSessionApi): void {
    if (this.disposed) return;
    this.paseo = paseo;
  }
  get(): PaseoSessionApi | null { return this.paseo; }
  isDisposed(): boolean { return this.disposed; }
  dispose(): void {
    this.disposed = true;
    this.paseo = null;
  }

  noteArchived(agentId: string): void {
    if (!agentId) return;
    if (!this.archivedIds.has(agentId) && this.archivedIds.size >= MAX_REMEMBERED_ARCHIVED_AGENTS) {
      const oldest = this.archivedIds.values().next().value;
      if (oldest !== undefined) this.archivedIds.delete(oldest);
    }
    this.archivedIds.add(agentId);
  }

  isArchived(agentId: string): boolean {
    return this.archivedIds.has(agentId);
  }
}
