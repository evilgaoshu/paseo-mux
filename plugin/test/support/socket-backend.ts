import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHerdrProvider, type ProviderHooks } from "../../server/provider.js";
import { registerManagementRpcs, type ManagementDeps } from "../../server/rpc.js";
import type { HarnessAdapter } from "../../server/harness/types.js";
import { HerdrClient } from "./herdr-socket-client.js";

/**
 * Test wiring: production injects the composite herdr-core + Rex + tmux backend; these suites drive the
 * provider and management RPCs end-to-end against `test/fake-herdr.ts` through the socket client instead.
 */
export function createSocketProvider(adapter: HarnessAdapter, getSocketPath: () => Promise<string>, hooks: ProviderHooks = {}) {
  return createHerdrProvider(adapter, getSocketPath, {
    createClient: async () => new HerdrClient(await getSocketPath()),
    ...hooks,
  });
}

export function registerSocketRpcs(server: Pick<PluginServerContext, "handle">, deps: ManagementDeps): () => void {
  return registerManagementRpcs(server, {
    request: (socketPath, method, params) => new HerdrClient(socketPath).request(method, params ?? {}),
    ...deps,
  });
}
