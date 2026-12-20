import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import type { RequestOptions } from "./backend/types.js";
import type { BackendKind, BackendsHealth } from "../shared/rpc.js";
import type { BackendMode, LaunchBackend } from "../shared/settings.js";
import { listPaneTargets } from "./backend/targets.js";
import { type AgentInfo, type PaneInfo, PaneListResultSchema } from "./backend/protocol.js";
import { createCompositeBackend, type CompositeBackendClient, type PaneBackendClient } from "./backend/composite.js";
import type { ManagementDeps } from "./rpc-context.js";

/** Backends whose list request succeeded: a set, or `"all"` for an injected single backend. */
export type SucceededBackends = ReadonlySet<BackendKind> | "all";

/** Backends that answered both listings (e.g. `agent.list` and `pane.list`), so a pane missing from both is gone. */
export function bothSucceeded(a: SucceededBackends, b: SucceededBackends): SucceededBackends {
  if (a === "all") return b;
  if (b === "all") return a;
  return new Set([...a].filter((kind) => b.has(kind)));
}

/** The request runner, agent listing and health of the backends active under one backend mode. */
export interface ActiveBackend {
  req: BackendRequestFn;
  capabilities?: (paneId?: string) => BackendCapabilities;
  subscribe?: CompositeBackendClient["subscribe"];
  listAgents: (options?: RequestOptions) => Promise<{ agents: AgentInfo[]; succeededBackends: SucceededBackends }>;
  /** `pane.list` with the backends that answered it (otherwise a partial outage silently drops that backend's panes). */
  listPanes: (options?: RequestOptions) => Promise<{ panes: PaneInfo[]; succeededBackends: SucceededBackends }>;
  version: string;
  backends?: BackendsHealth;
}

/** Settings/config intent used to classify whether a backend was explicitly configured by the user. */
export interface BackendConfigIntent {
  defaultLaunchBackend?: LaunchBackend;
  herdrCoreSocketPath?: string;
  rexBin?: string;
}

export interface ActiveBackendResolver {
  /**
   * Resolve the active request runner + per-backend health: `deps.backend` as-is when injected (tests), otherwise
   * every configured backend (`herdr-core`, `rex`, `tmux`) composed under `backendMode`. Reuses the composite client
   * instance until backend mode or underlying client instances change. Never starts a backend.
   * `recheckUnavailable`: a user action re-probes once instead of failing on a cached "nothing is available" (the
   * user may have just started a backend); polling keeps the cached backoff.
   */
  resolve(mode: BackendMode | undefined, options?: { recheckUnavailable?: boolean; intent?: BackendConfigIntent }): Promise<ActiveBackend>;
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
  const resolveTmuxClient = async (): Promise<PaneBackendClient | null> => {
    if (!deps.tmuxClient) return null;
    return typeof deps.tmuxClient === "function" ? await deps.tmuxClient() : deps.tmuxClient;
  };

  // Tracks backends reachable at least once during this plugin run (survives `reset()`).
  const everAvailable = new Set<BackendKind>();

  const computeConfigured = (
    effectiveMode: BackendMode,
    intent: BackendConfigIntent | undefined,
  ): Record<BackendKind, boolean> => {
    const env = deps.env ?? process.env;
    return {
      "herdr-core":
        effectiveMode === "herdr-core" ||
        (effectiveMode === "auto" && intent?.defaultLaunchBackend === "herdr-core") ||
        Boolean(intent?.herdrCoreSocketPath?.trim()) ||
        Boolean(env.HC_SOCKET?.trim()),
      rex:
        effectiveMode === "rex" ||
        (effectiveMode === "auto" && intent?.defaultLaunchBackend === "rex") ||
        Boolean(intent?.rexBin?.trim()),
      tmux:
        effectiveMode === "tmux" ||
        (effectiveMode === "auto" && intent?.defaultLaunchBackend === "tmux"),
    };
  };

  const overlayHealthMeta = (
    health: BackendsHealth,
    configured: Readonly<Record<BackendKind, boolean>>,
  ): BackendsHealth => ({
    ...health,
    ...(health.herdrCore
      ? {
          herdrCore: health.herdrCore.enabled
            ? {
                ...health.herdrCore,
                configured: configured["herdr-core"],
                wasAvailable: health.herdrCore.available || everAvailable.has("herdr-core"),
              }
            : health.herdrCore,
        }
      : {}),
    ...(health.rex
      ? {
          rex: health.rex.enabled
            ? {
                ...health.rex,
                configured: configured.rex,
                wasAvailable: health.rex.available || everAvailable.has("rex"),
              }
            : health.rex,
        }
      : {}),
    tmux: health.tmux.enabled
      ? {
          ...health.tmux,
          configured: configured.tmux,
          wasAvailable: health.tmux.available || everAvailable.has("tmux"),
        }
      : health.tmux,
  });

  let cachedComposite: {
    mode: BackendMode;
    herdrCore: PaneBackendClient | null;
    rex: PaneBackendClient | null;
    tmux: PaneBackendClient | null;
    client: CompositeBackendClient;
  } | null = null;

  const resolveActiveBackend = async (
    mode: BackendMode | undefined,
    { recheckUnavailable = false, intent }: { recheckUnavailable?: boolean; intent?: BackendConfigIntent } = {},
  ): Promise<ActiveBackend> => {
    const effectiveMode: BackendMode = mode ?? "auto";
    if (deps.backend) {
      const { version } = await deps.backend.connect();
      const req = deps.backend.request;
      return {
        req,
        ...(deps.backend.capabilities ? { capabilities: (paneId?: string) => deps.backend!.capabilities!(paneId) } : {}),
        ...(deps.backend.subscribe ? { subscribe: deps.backend.subscribe.bind(deps.backend) } : {}),
        listAgents: async (reqOptions) => ({
          agents: await listPaneTargets(req, reqOptions?.signal ? { signal: reqOptions.signal } : {}),
          succeededBackends: "all" as const,
        }),
        listPanes: async (reqOptions) => ({
          panes: PaneListResultSchema.parse(await req("pane.list", {}, reqOptions)).panes,
          succeededBackends: "all" as const,
        }),
        version,
      };
    }
    const resolvedIntent: BackendConfigIntent | undefined =
      intent ??
      (await deps.readSettings().then(
        (settings) => ({
          defaultLaunchBackend: settings.defaultLaunchBackend,
          herdrCoreSocketPath: settings.herdrCoreSocketPath,
          rexBin: settings.rexBin,
        }),
        () => undefined,
      ));
    const configured = computeConfigured(effectiveMode, resolvedIntent);
    const useHerdrCore = effectiveMode === "auto" || effectiveMode === "herdr-core";
    const useRex = effectiveMode === "auto" || effectiveMode === "rex";
    const useTmux = effectiveMode === "auto" || effectiveMode === "tmux";
    const [herdrCoreClient, rexClient, tmuxClient] = await Promise.all([
      useHerdrCore ? resolveHerdrCoreClient() : Promise.resolve(null),
      useRex ? resolveRexClient() : Promise.resolve(null),
      useTmux ? resolveTmuxClient() : Promise.resolve(null),
    ]);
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
        configured,
        everAvailable,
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
    backends = overlayHealthMeta(backends, configured);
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
      req: (method, params, reqOptions) => composite.request(method, params, reqOptions),
      capabilities: (paneId?: string) => composite.capabilities(paneId),
      subscribe: (subscriptions, subOptions) => composite.subscribe(subscriptions, subOptions),
      listAgents: (reqOptions) => composite.listAgentsWithSources({}, reqOptions),
      listPanes: (reqOptions) => composite.listPanesWithSources({}, reqOptions),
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
