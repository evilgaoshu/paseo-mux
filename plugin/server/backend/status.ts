import type { IntegrationListResult, PingResult } from "./protocol.js";
import type { RequestOptions } from "./types.js";

export interface BackendStatus {
  available: boolean;
  diagnostic?: string;
}

/**
 * Provider `status()` probe: the backend must answer `ping`. When the adapter has a session hook
 * (`integration !== null`), its install state is reported as a diagnostic only — every backend works
 * without the hook, it just binds transcripts by process scan instead of by session id.
 */
export async function checkBackendStatus(
  client: {
    ping(options?: RequestOptions): Promise<PingResult>;
    integrationList(options?: RequestOptions): Promise<IntegrationListResult>;
  },
  integration: string | null,
): Promise<BackendStatus> {
  let ping: PingResult;
  try {
    ping = await client.ping();
  } catch (error) {
    return { available: false, diagnostic: `No terminal backend is reachable: ${String(error)}` };
  }
  if (integration === null) return { available: true };
  const caps = ping.capabilities && typeof ping.capabilities === "object"
    ? (ping.capabilities as { backend?: unknown })
    : undefined;
  const backend = typeof caps?.backend === "string" ? caps.backend : "terminal";
  let list: IntegrationListResult;
  try {
    list = await client.integrationList();
  } catch (error) {
    return { available: true, diagnostic: `Optional ${backend} session hook check failed: ${String(error)}` };
  }
  const info = list.integrations.find((entry) => entry.target === integration);
  if (info?.state === "current") return { available: true };
  if (info?.state === "outdated") {
    return {
      available: true,
      diagnostic: `Optional ${backend} session hook for "${integration}" is outdated; update from Mux → Hooks or Settings → Plugins → Mux → Session hooks`,
    };
  }
  if (info?.state === "unknown") {
    return {
      available: true,
      diagnostic: `Optional ${backend} session hook for "${integration}" could not be checked`,
    };
  }
  return {
    available: true,
    diagnostic: `Optional ${backend} session hook for "${integration}" is not installed (install from Mux → Hooks or Settings → Plugins → Mux → Session hooks for full JSONL transcript binding)`,
  };
}
