import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import type { OriginRecord } from "./origin-owner.js";

export type AgentMetadataPatch = Parameters<ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>["setMetadata"]>[0];

/**
 * The slice of Paseo's `PaseoAgentHandle` used by session metadata mirroring and the approvals bridge.
 * `setMetadata` is optional so older hosts and minimal test fakes remain assignable.
 */
export interface PaseoAgentHandle {
  respondToPermission(options: { requestId: string; response: ProviderPermissionResponse }): Promise<void>;
  setMetadata?(patch: AgentMetadataPatch): Promise<void>;
  refresh?(requestId?: string): Promise<{ agent: { id: string; archivedAt?: string | null } & OriginRecord } | null>;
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
 * `server.paseo`, the plugin's own client (Paseo 0.23.0+): connected before the server entry runs and open until the
 * plugin stops. Detected by shape, as the pinned SDK types predate it; earlier Paseo does not have it.
 */
export function ownPaseoOf(server: object): PaseoSessionApi | null {
  const own = (server as { paseo?: PaseoSessionApi }).paseo;
  return typeof own?.agents?.ref === "function" ? own : null;
}

/**
 * Whether this RPC or subscription call may reload chats itself, so the plugin may do it for the caller with its own
 * client. Paseo before 0.23.0 reports no account and hands every handler the plugin's own client.
 */
export function mayReloadChats(context: object): boolean {
  const permissions = (context as { account?: { permissions?: readonly string[] } }).account?.permissions;
  return !permissions || permissions.includes("workspace.write");
}

/**
 * Holder for the long-lived Paseo API handle and recently observed agent archive events. Provider code and work that
 * outlives a handler have no other way to reach Paseo.
 *
 * Paseo 0.23.0 gives each RPC and subscription a `context.paseo` with the caller's rights, closed when the handler
 * returns or the subscription ends; the long-lived handle there is the plugin's own (`ownPaseoOf`), and captured ones
 * are ignored. Earlier Paseo hands one `PaseoApi` to every hook and handler of a plugin, open until the plugin stops,
 * so there the captured one is kept. `dispose()` clears it so in-flight best-effort callers can tell our own shutdown
 * from an unexpected runtime disconnect.
 */
export class PaseoHost {
  private paseo: PaseoSessionApi | null;
  private disposed = false;
  private readonly archivedIds = new Set<string>();

  constructor(private readonly own: PaseoSessionApi | null = null) {
    this.paseo = own;
  }

  capture(paseo: PaseoSessionApi): void {
    if (this.disposed || this.own) return;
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
