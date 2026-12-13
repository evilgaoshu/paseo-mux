import { BackendError, type RequestOptions } from "./types.js";
import { PaneListResultSchema, WorkspaceListResultSchema } from "./protocol.js";
import type { BackendMode } from "../../shared/settings.js";
import type { BackendHealthReason, BackendKind, BackendsHealth } from "../../shared/rpc.js";
import { remoteHostOf } from "../../shared/remote.js";
import type { PaneBackendClient } from "./composite.js";

/** Default TTL (ms) for caching `CompositeBackendClient.checkHealth()` results. */
export const DEFAULT_HEALTH_CACHE_TTL_MS = 10_000;

export interface HealthCheckOptions extends RequestOptions {
  /** Bypass any cached health snapshot and force a fresh probe. */
  force?: boolean;
}

export interface CompositeHealthDeps {
  mode: BackendMode;
  herdrCore: PaneBackendClient | null;
  rex: PaneBackendClient | null;
  tmux: PaneBackendClient | null;
  includeRex: boolean;
  configured?: Partial<Record<BackendKind, boolean>>;
  everAvailable: Set<BackendKind>;
  healthCacheTtlMs?: number;
  now?: () => number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Create a cached health prober across `herdr-core`, `rex`, and `tmux` with TTL caching,
 * shared in-flight request deduplication, and monotonic sequence ordering.
 */
export function createCompositeHealthChecker(
  deps: CompositeHealthDeps,
): (reqOptions?: HealthCheckOptions) => Promise<BackendsHealth> {
  const { mode, herdrCore, rex, tmux, includeRex, everAvailable } = deps;
  const isConfigured = (kind: BackendKind): boolean => mode === kind || Boolean(deps.configured?.[kind]);
  const probeFailureReason = (error: unknown): BackendHealthReason =>
    error instanceof BackendError && error.healthReason ? error.healthReason : "failed";

  const healthCacheTtlMs = Math.max(0, deps.healthCacheTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS);
  const now = deps.now ?? Date.now;
  let cachedHealth: { value: BackendsHealth; at: number } | null = null;
  let cachedHealthSeq = 0;
  let healthProbeSeq = 0;
  let healthInFlight: Promise<BackendsHealth> | null = null;

  async function probeHealth(reqOptions?: RequestOptions): Promise<BackendsHealth> {
    const probeHerdrCore = async (): Promise<NonNullable<BackendsHealth["herdrCore"]>> => {
      if (!herdrCore) return { enabled: false, available: false, version: null, terminals: 0, error: null };
      try {
        const pong = await herdrCore.ping(reqOptions);
        everAvailable.add("herdr-core");
        const caps = pong.capabilities as Record<string, unknown> | undefined;
        const version = (typeof caps?.herdrCoreVersion === "string" && caps.herdrCoreVersion.trim())
          ? caps.herdrCoreVersion.trim()
          : (typeof caps?.hcVersion === "string" && caps.hcVersion.trim())
            ? caps.hcVersion.trim()
            : pong.version;
        let terminals: number;
        let remoteTerminals: number | undefined;
        if (typeof caps?.remoteTerminals === "number" && Number.isFinite(caps.remoteTerminals) && caps.remoteTerminals >= 0) {
          remoteTerminals = Math.floor(caps.remoteTerminals);
        }
        if (typeof caps?.liveTerminals === "number" && Number.isFinite(caps.liveTerminals)) {
          terminals = caps.liveTerminals;
        } else if (typeof caps?.terminals === "number" && Number.isFinite(caps.terminals)) {
          terminals = caps.terminals;
        } else {
          try {
            const panes = PaneListResultSchema.parse(await herdrCore.request("pane.list", {}, reqOptions));
            let localCount = 0;
            let remoteCount = 0;
            for (const pane of panes.panes) {
              if (remoteHostOf(pane.pane_id) !== null) remoteCount += 1;
              else localCount += 1;
            }
            terminals = localCount;
            if (remoteTerminals === undefined) remoteTerminals = remoteCount;
          } catch {
            terminals = 0;
          }
        }
        return {
          enabled: true,
          available: true,
          reason: "ready",
          configured: isConfigured("herdr-core"),
          wasAvailable: true,
          version,
          terminals,
          ...(remoteTerminals !== undefined ? { remoteTerminals } : {}),
          error: null,
        };
      } catch (error) {
        return {
          enabled: true,
          available: false,
          reason: probeFailureReason(error),
          configured: isConfigured("herdr-core"),
          wasAvailable: everAvailable.has("herdr-core"),
          version: null,
          terminals: 0,
          error: errorMessage(error),
        };
      }
    };

    const probeRex = async (): Promise<NonNullable<BackendsHealth["rex"]>> => {
      if (!rex) return { enabled: false, available: false, version: null, sessions: 0, error: null };
      try {
        const pong = await rex.ping(reqOptions);
        everAvailable.add("rex");
        const caps = pong.capabilities as Record<string, unknown> | undefined;
        const version = typeof caps?.rexVersion === "string" && caps.rexVersion.trim()
          ? caps.rexVersion.trim()
          : pong.version;
        let sessions: number;
        let remoteSessions: number | undefined;
        if (typeof caps?.remoteSessions === "number" && Number.isFinite(caps.remoteSessions) && caps.remoteSessions >= 0) {
          remoteSessions = Math.floor(caps.remoteSessions);
        }
        if (typeof caps?.sessions === "number" && Number.isFinite(caps.sessions)) {
          sessions = caps.sessions;
        } else {
          try {
            const ws = WorkspaceListResultSchema.parse(await rex.request("workspace.list", {}, reqOptions));
            let localCount = 0;
            let remoteCount = 0;
            for (const workspace of ws.workspaces) {
              if (remoteHostOf(workspace.workspace_id) !== null) remoteCount += 1;
              else localCount += 1;
            }
            sessions = localCount;
            if (remoteSessions === undefined && remoteCount > 0) remoteSessions = remoteCount;
          } catch {
            sessions = 0;
          }
        }
        return {
          enabled: true,
          available: true,
          reason: "ready",
          configured: isConfigured("rex"),
          wasAvailable: true,
          version,
          sessions,
          ...(remoteSessions !== undefined ? { remoteSessions } : {}),
          error: null,
        };
      } catch (error) {
        return {
          enabled: true,
          available: false,
          reason: probeFailureReason(error),
          configured: isConfigured("rex"),
          wasAvailable: everAvailable.has("rex"),
          version: null,
          sessions: 0,
          error: errorMessage(error),
        };
      }
    };

    const probeTmux = async (): Promise<BackendsHealth["tmux"]> => {
      if (!tmux) return { enabled: false, available: false, version: null, sessions: 0, error: null };
      try {
        const pong = await tmux.ping(reqOptions);
        everAvailable.add("tmux");
        const caps = pong.capabilities as Record<string, unknown> | undefined;
        const version = typeof caps?.tmuxVersion === "string" && caps.tmuxVersion.trim()
          ? caps.tmuxVersion.trim()
          : pong.version;
        let sessions: number;
        if (typeof caps?.sessions === "number" && Number.isFinite(caps.sessions)) {
          sessions = caps.sessions;
        } else {
          try {
            const ws = WorkspaceListResultSchema.parse(await tmux.request("workspace.list", {}, reqOptions));
            sessions = ws.workspaces.length;
          } catch {
            sessions = 0;
          }
        }
        return {
          enabled: true,
          available: true,
          reason: "ready",
          configured: isConfigured("tmux"),
          wasAvailable: true,
          version,
          sessions,
          error: null,
        };
      } catch (error) {
        return {
          enabled: true,
          available: false,
          reason: probeFailureReason(error),
          configured: isConfigured("tmux"),
          wasAvailable: everAvailable.has("tmux"),
          version: null,
          sessions: 0,
          error: errorMessage(error),
        };
      }
    };

    const [herdrCoreHealth, rexHealth, tmuxHealth] = await Promise.all([probeHerdrCore(), probeRex(), probeTmux()]);
    return {
      mode,
      herdrCore: herdrCoreHealth,
      ...(includeRex ? { rex: rexHealth } : {}),
      tmux: tmuxHealth,
    };
  }

  return async function checkHealth(reqOptions?: HealthCheckOptions): Promise<BackendsHealth> {
    const force = Boolean(reqOptions?.force);
    if (!force && healthCacheTtlMs > 0 && cachedHealth) {
      const age = now() - cachedHealth.at;
      if (age >= 0 && age < healthCacheTtlMs) return cachedHealth.value;
    }
    const useSharedInFlight = !force && !reqOptions?.signal && healthCacheTtlMs > 0;
    if (useSharedInFlight && healthInFlight) {
      return healthInFlight;
    }
    const seq = ++healthProbeSeq;
    const run = probeHealth(reqOptions).then((result) => {
      if (healthCacheTtlMs > 0 && !reqOptions?.signal?.aborted && seq >= cachedHealthSeq) {
        cachedHealthSeq = seq;
        cachedHealth = { value: result, at: now() };
      }
      return result;
    });
    if (useSharedInFlight) {
      healthInFlight = run;
      try {
        return await run;
      } finally {
        if (healthInFlight === run) healthInFlight = null;
      }
    }
    return run;
  };
}
