import { createHash } from "node:crypto";
import type {
  ProviderCatalogOptions,
  ProviderEvent,
  ProviderInput,
  ProviderInspection,
  ProviderInstallation,
  ProviderInstallationContext,
  ProviderStatus,
} from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, HarnessConfig, PaneObservation } from "./harness/types.js";
import type { AdapterResolver } from "./harness/resolve.js";
import { probeCliVersions } from "./cli-versions.js";
import { checkBackendStatus } from "./backend/status.js";
import type { PaneBackendClient } from "./backend/composite.js";
import { listPaneTargets } from "./backend/targets.js";
import type { AgentInfo } from "./backend/protocol.js";
import { discoverSessions } from "./discovery.js";
import type { MuxHarnessSession } from "./session.js";
import type { ModelCache } from "./config.js";

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function buildProviderInstallation(
  adapter: HarnessAdapter,
  hooks: { inspectCliVersion?: (adapter: HarnessAdapter, signal: AbortSignal) => Promise<string | null> },
): ProviderInstallation | undefined {
  const cliVersion = adapter.cliVersion;
  if (!adapter.installation && !cliVersion) return undefined;
  return {
    ...(adapter.installation?.installUrl ? { installUrl: adapter.installation.installUrl } : {}),
    ...(adapter.installation?.updateUrl ? { updateUrl: adapter.installation.updateUrl } : {}),
    ...(cliVersion
      ? {
          async inspect(context: ProviderInstallationContext): Promise<ProviderInspection> {
            if (context.signal.aborted) throw abortError(context.signal);
            const version = hooks.inspectCliVersion
              ? await raceWithSignal(hooks.inspectCliVersion(adapter, context.signal), context.signal)
              : await raceWithSignal(
                  probeCliVersions({
                    agents: [
                      {
                        id: adapter.id,
                        command: cliVersion.command,
                        args: cliVersion.args,
                        ...(cliVersion.fallbackArgs ? { fallbackArgs: cliVersion.fallbackArgs } : {}),
                      },
                    ],
                    agentsOnly: true,
                    force: true,
                  }).then((result) => result.agents[adapter.id] ?? null),
                  context.signal,
                );
            if (context.signal.aborted) throw abortError(context.signal);
            return version ? { status: "installed", version } : { status: "not_installed" };
          },
        }
      : {}),
  };
}

export async function getProviderCatalogCacheKey(
  adapter: HarnessAdapter,
  options: ProviderCatalogOptions,
  modelCache: ModelCache,
): Promise<string | undefined> {
  const adapterKey = await adapter.getCatalogCacheKey?.({
    scope: options.scope,
    cwd: options.scope === "workspace" ? options.cwd : undefined,
  });
  if (adapterKey === undefined) return undefined;
  const launch = options.launch
    ? {
        command: options.launch.command,
        args: options.launch.args,
        env: Object.entries(options.launch.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      }
    : null;
  const observed = modelCache.observedKey();
  return createHash("sha256")
    .update(JSON.stringify([adapter.id, adapterKey, launch, ...(observed ? [observed] : [])]))
    .digest("hex");
}

export async function checkProviderStatus(
  adapter: HarnessAdapter,
  client: () => Promise<PaneBackendClient>,
): Promise<ProviderStatus> {
  try {
    const backend = await client();
    const result = await checkBackendStatus(backend, adapter.muxIntegration);
    if (!result.available) return { available: false, diagnostic: result.diagnostic ?? "No terminal backend is reachable" };
    // Import still works read-only without the companion, so the provider stays available.
    let companion: { ok: boolean; diagnostic?: string } | undefined;
    try { companion = await adapter.inputCompanionStatus?.(); }
    catch (error) { companion = { ok: false, diagnostic: `Input companion check failed: ${String(error)}` }; }
    return companion && !companion.ok
      ? { available: true, diagnostic: companion.diagnostic }
      : { available: true, diagnostic: result.diagnostic };
  } catch (error) {
    return { available: false, diagnostic: `No terminal backend is reachable: ${String(error)}` };
  }
}

export interface CatalogLoaderContext {
  adapter: HarnessAdapter;
  modelCache: ModelCache;
  sessions: ReadonlyMap<string, MuxHarnessSession>;
  connectionSignal: AbortSignal;
  isClosed: () => boolean;
  emit: (event: ProviderEvent) => void;
}

interface CatalogInFlight {
  promise: Promise<HarnessConfig | null>;
  abort: AbortController;
  waiters: number;
}

export function createCatalogLoader(ctx: CatalogLoaderContext) {
  const catalogInFlight = new Map<string | undefined, CatalogInFlight>();

  return {
    async load(input: Extract<ProviderInput, { type: "catalog" }>, reqSignal: AbortSignal): Promise<void> {
      if (ctx.modelCache.stale) {
        // Any live, validated session can list the install-wide models; a failure never fails the catalog.
        let refreshed = false;
        for (const session of ctx.sessions.values()) {
          if (ctx.isClosed() || reqSignal.aborted) return;
          if (await session.config.refreshModels(reqSignal).catch(() => false)) {
            refreshed = true;
            break;
          }
        }
        if (ctx.isClosed() || reqSignal.aborted) return;
        if (!refreshed && typeof ctx.adapter.readCatalog === "function") {
          const flightKey = input.cwd;
          let flight = catalogInFlight.get(flightKey);
          if (!flight) {
            const flightAbort = new AbortController();
            const flightSignal = AbortSignal.any([ctx.connectionSignal, flightAbort.signal]);
            const entry: CatalogInFlight = {
              abort: flightAbort,
              waiters: 0,
              promise: Promise.resolve()
                .then(() => ctx.adapter.readCatalog!({ cwd: input.cwd, signal: flightSignal }))
                .catch(() => null)
                .finally(() => {
                  if (catalogInFlight.get(flightKey) === entry) catalogInFlight.delete(flightKey);
                }),
            };
            flight = entry;
            catalogInFlight.set(flightKey, entry);
          }
          flight.waiters++;
          let released = false;
          const releaseWaiter = () => {
            if (released) return;
            released = true;
            flight.waiters--;
            if (flight.waiters <= 0) {
              if (catalogInFlight.get(flightKey) === flight) catalogInFlight.delete(flightKey);
              flight.abort.abort(new DOMException("Request canceled", "AbortError"));
            }
          };
          const discovered = await new Promise<HarnessConfig | null>((resolve) => {
            if (reqSignal.aborted) {
              releaseWaiter();
              resolve(null);
              return;
            }
            const onAbort = () => {
              releaseWaiter();
              resolve(null);
            };
            reqSignal.addEventListener("abort", onAbort, { once: true });
            void flight.promise.then((result) => {
              reqSignal.removeEventListener("abort", onAbort);
              if (!released) {
                released = true;
                flight.waiters--;
              }
              resolve(result);
            });
          });
          if (ctx.isClosed() || reqSignal.aborted) return;
          if (discovered && discovered.models.length > 0) ctx.modelCache.update(discovered);
        }
      }
      if (ctx.isClosed() || reqSignal.aborted) return;
      ctx.emit({ type: "catalog", requestId: input.requestId, catalog: ctx.modelCache.catalog() });
    },
  };
}

export interface SessionsDiscoveryContext {
  adapter: HarnessAdapter;
  resolver: AdapterResolver;
  client: () => Promise<PaneBackendClient>;
  isEnabled?: () => Promise<boolean>;
  isClosed: () => boolean;
  emit: (event: ProviderEvent) => void;
}

export async function handleSessionsDiscovery(
  ctx: SessionsDiscoveryContext,
  input: Extract<ProviderInput, { type: "sessions" }>,
  reqSignal: AbortSignal,
): Promise<void> {
  if (ctx.isEnabled && !(await ctx.isEnabled())) {
    if (ctx.isClosed() || reqSignal.aborted) return;
    ctx.emit({ type: "sessions", requestId: input.requestId, sessions: [] });
    return;
  }
  if (ctx.isClosed() || reqSignal.aborted) return;
  const backend = await ctx.client();
  if (ctx.isClosed() || reqSignal.aborted) return;
  const agents = await listPaneTargets(
    (method, params, options) => backend.request(method, params, options),
    { signal: reqSignal },
  );
  if (ctx.isClosed() || reqSignal.aborted) return;
  const summaries = await discoverSessions(ctx.adapter, agents, input, {
    resolver: ctx.resolver,
    signal: reqSignal,
    // A pane-mode adapter reads panes through a discovery-scoped observation on this connection.
    ...(ctx.adapter.binding === "pane"
      ? {
          observe: (agent: AgentInfo, signal: AbortSignal): PaneObservation => ({
            terminalId: agent.terminal_id,
            paneId: () => agent.pane_id,
            // The discovery scope must still abort a read whose adapter passed its own, longer-lived signal.
            request: (method, params, options) =>
              backend.request(method, params, {
                ...options,
                signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
              }),
            signal,
          }),
        }
      : {}),
  });
  if (ctx.isClosed() || reqSignal.aborted) return;
  ctx.emit({ type: "sessions", requestId: input.requestId, sessions: summaries });
}
