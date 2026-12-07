import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createMuxProvider, type ProviderHooks } from "../../server/provider.js";
import { registerManagementRpcs, type ManagementDeps } from "../../server/rpc.js";
import type { BackendRequestFn } from "../../server/backend/pane-backend.js";
import type { HarnessAdapter } from "../../server/harness/types.js";
import { HerdrClient } from "./herdr-socket-client.js";

/**
 * Test wiring: production injects the composite herdr-core + Rex + tmux backend; these suites drive the
 * provider and management RPCs end-to-end against `test/fake-herdr.ts` through the socket client instead.
 */
export function createSocketProvider(adapter: HarnessAdapter, getSocketPath: () => Promise<string>, hooks: ProviderHooks = {}) {
  return createMuxProvider(adapter, getSocketPath, {
    createClient: async () => new HerdrClient(await getSocketPath()),
    ...hooks,
  });
}

export interface SocketRpcDeps extends Omit<ManagementDeps, "backend"> {
  /** The fake backend's socket. */
  socketPath: string;
  /** Replaces the reachability check (default: reachable, version 0.9.3); throw to simulate a backend that is down. */
  connect?: () => Promise<{ version: string }>;
  /** Replaces the socket request runner. */
  request?: BackendRequestFn;
}

export function registerSocketRpcs(server: Pick<PluginServerContext, "handle">, { socketPath, connect, request, ...deps }: SocketRpcDeps): () => void {
  return registerManagementRpcs(server, {
    backend: {
      connect: connect ?? (async () => ({ version: "0.9.3" })),
      request: request ?? ((method, params) => new HerdrClient(socketPath).request(method, params ?? {})),
    },
    ...deps,
  });
}
