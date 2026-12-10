import type { BackendRequestFn } from "./backend/pane-backend.js";
import type { BackendKind, BackendsHealth } from "../shared/rpc.js";
import type { BackendMode } from "../shared/settings.js";
import { listPaneTargets } from "./backend/targets.js";
import type { AgentInfo } from "./backend/protocol.js";
import { createCompositeBackend, type CompositeBackendClient, type PaneBackendClient } from "./backend/composite.js";
import type { ManagementDeps } from "./rpc-context.js";

/** The request runner, agent listing and health of the backends active under one backend mode. */
export interface ActiveBackend {
  req: BackendRequestFn;
  listAgents: () => Promise<{ agents: AgentInfo[]; succeededBackends: ReadonlySet<BackendKind> | "all" }>;
  version: string;
  backends?: BackendsHealth;
}

export interface ActiveBackendResolver {
  /**
   * Resolve the active request runner + per-backend health: `deps.backend` as-is when injected (tests), otherwise
   * every configured backend (`herdr-core`, `rex`, `tmux`) composed under `backendMode`. Reuses the composite client
   * instance until backend mode or underlying client instances change. Never starts a backend.
   * `recheckUnavailable`: a user action re-probes once instead of failing on a cached "nothing is available" (the
   * user may have just started a backend); polling keeps the cached backoff.
   */
  resolve(mode: BackendMode | undefined, options?: { recheckUnavailable?: boolean }): Promise<ActiveBackend>;
  /** Drops the cached composite client (plugin shutdown). */
  reset(): void;
}

export function createActiveBackendResolver(deps: ManagementDeps, now: () => number): ActiveBackendResolver {
  const resolveHerdrCoreClient = async (): Promise<PaneBackendClient | null> => {
    if (!deps.herdrCoreClient) return null;
    return typeof deps.herdrCoreClient === "function" ? await deps.herdrCoreClient() : deps.herdrCoreClient;
  };
  const resolveRexClient = async (): Promise<PaneBackendClient | null> => {
    if (!deps.rexClient) return null;
    return typeof deps.rexClient === "function" ? await deps.rexClient() : deps.rexClient;
  };

  let cachedComposite: {
    mode: BackendMode;
    herdrCore: PaneBackendClient | null;
    rex: PaneBackendClient | null;
    tmux: PaneBackendClient | null;
    client: CompositeBackendClient;
  } | null = null;

  const resolveActiveBackend = async (
    mode: BackendMode | undefined,
    { recheckUnavailable = false }: { recheckUnavailable?: boolean } = {},
  ): Promise<ActiveBackend> => {
    const effectiveMode: BackendMode = mode ?? "auto";
    if (deps.backend) {
      const { version } = await deps.backend.connect();
      const req = deps.backend.request;
      return {
        req,
        listAgents: async () => ({ agents: await listPaneTargets(req), succeededBackends: "all" as const }),
        version,
      };
    }
    const useHerdrCore = effectiveMode === "auto" || effectiveMode === "herdr-core";
    const useRex = effectiveMode === "auto" || effectiveMode === "rex";
    const useTmux = effectiveMode === "auto" || effectiveMode === "tmux";
    const [herdrCoreClient, rexClient] = await Promise.all([
      useHerdrCore ? resolveHerdrCoreClient() : Promise.resolve(null),
      useRex ? resolveRexClient() : Promise.resolve(null),
    ]);
    const tmuxClient = useTmux ? (deps.tmuxClient ?? null) : null;
    let composite: CompositeBackendClient;
    if (
      cachedComposite &&
      cachedComposite.mode === effectiveMode &&
      cachedComposite.herdrCore === herdrCoreClient &&
      cachedComposite.rex === rexClient &&
      cachedComposite.tmux === tmuxClient
    ) {
      composite = cachedComposite.client;
    } else {
      composite = createCompositeBackend({
        mode: effectiveMode,
        ...(deps.herdrCoreClient !== undefined ? { herdrCore: herdrCoreClient } : {}),
        ...(deps.rexClient !== undefined ? { rex: rexClient } : {}),
        tmux: tmuxClient,
        now,
        ...(deps.healthCacheTtlMs !== undefined ? { healthCacheTtlMs: deps.healthCacheTtlMs } : {}),
      });
      cachedComposite = {
        mode: effectiveMode,
        herdrCore: herdrCoreClient,
        rex: rexClient,
        tmux: tmuxClient,
        client: composite,
      };
    }
    const anyAvailableIn = (health: BackendsHealth): boolean =>
      Boolean(health.herdrCore?.available) || Boolean(health.rex?.available) || health.tmux.available;
    let backends = await composite.checkHealth();
    if (!anyAvailableIn(backends) && recheckUnavailable) backends = await composite.checkHealth({ force: true });
    if (!anyAvailableIn(backends)) {
      const parts = [
        backends.herdrCore?.enabled ? `herdr-core: ${backends.herdrCore.error ?? "unavailable"}` : null,
        backends.rex?.enabled ? `Rex: ${backends.rex.error ?? "unavailable"}` : null,
        backends.tmux.enabled ? `tmux: ${backends.tmux.error ?? "unavailable"}` : null,
      ].filter(Boolean);
      const err = new Error(parts.join("; ") || "No terminal backend is available") as Error & { backends?: BackendsHealth };
      err.backends = backends;
      throw err;
    }
    const versionParts = [
      backends.herdrCore?.available ? `herdr-core ${backends.herdrCore.version ?? "available"}` : null,
      backends.rex?.available ? `Rex ${backends.rex.version ?? "available"}` : null,
      backends.tmux.available ? `tmux ${backends.tmux.version ?? "available"}` : null,
    ].filter(Boolean);
    return {
      req: (method, params) => composite.request(method, params),
      listAgents: () => composite.listAgentsWithSources({}),
      version: versionParts.join(" · ") || "available",
      backends,
    };
  };

  return {
    resolve: resolveActiveBackend,
    reset: () => {
      cachedComposite = null;
    },
  };
}
