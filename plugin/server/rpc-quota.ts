import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxCompanionRpc, muxQuotaRefreshRpc, legacyQuotaRefreshRpcs, type CompanionStatus } from "../shared/rpc.js";
import type { HarnessAdapter, QuotaSnapshot } from "./harness/types.js";
import type { ManagementContext } from "./rpc-context.js";
import { errorMessage } from "./rpc-support.js";

export function registerCompanionRpc(server: Pick<PluginServerContext, "handle">, { deps, hostContext }: ManagementContext): void {
  server.handle(muxCompanionRpc, async ({ action }) => {
    const adapter = deps.harnesses.find((candidate) => candidate.companionStatus && candidate.installCompanion);
    if (!adapter) throw new Error("No enabled agent uses an input companion.");
    const ctx = hostContext();
    const status = action === "status"
      ? await adapter.companionStatus!(ctx).catch((): CompanionStatus => ({ state: "unknown" }))
      : await adapter.installCompanion!(ctx, { replace: action === "replace" });
    return status.path === undefined ? { state: status.state } : { state: status.state, path: status.path };
  });
}

/** `mux.quota.refresh` and the legacy per-adapter refresh RPCs, sharing one in-flight/cooldown state per adapter. */
export function registerQuotaRefreshRpcs(server: Pick<PluginServerContext, "handle">, ctx: ManagementContext): void {
  const { deps, resolver, now, hostContext } = ctx;
  // Manual-only per-adapter quota refresh — strictly triggered by explicit user click, never polled.
  const DEFAULT_QUOTA_REFRESH_COOLDOWN_MS = 60_000;
  const quotaRefreshInFlight = new Map<string, Promise<QuotaSnapshot>>();
  const lastQuotaRefreshAttemptAt = new Map<string, number>();

  const conciseQuotaError = (error: unknown): string => {
    const firstLine = errorMessage(error).split(/\r?\n/)[0]?.trim() || "Unknown error";
    const clipped = firstLine.length > 88 ? `${firstLine.slice(0, 87)}…` : firstLine;
    return `Refresh failed: ${clipped}`;
  };

  const runQuotaRefresh = (adapter: HarnessAdapter, rpcName: string): Promise<QuotaSnapshot> => {
    const refresh = adapter.refreshQuota;
    if (!refresh) {
      throw new Error(`Harness "${adapter.label}" does not support manual quota refresh.`);
    }
    console.log(`[mux-harness] ${rpcName} invoked (${adapter.id})`);
    const inFlight = quotaRefreshInFlight.get(adapter.id);
    if (inFlight) return inFlight;

    const cooldownMs =
      deps.quotaRefreshCooldownMs ?? adapter.quotaRefreshCooldownMs ?? DEFAULT_QUOTA_REFRESH_COOLDOWN_MS;
    const lastAttempt = lastQuotaRefreshAttemptAt.get(adapter.id);
    const elapsed = lastAttempt === undefined ? Infinity : now() - lastAttempt;
    if (elapsed < cooldownMs) {
      const waitSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
      throw new Error(`Quota was refreshed recently; wait ${waitSec}s before refreshing again.`);
    }

    lastQuotaRefreshAttemptAt.set(adapter.id, now());
    const run = (async (): Promise<QuotaSnapshot> => {
      try {
        const snapshot = await refresh({
          host: hostContext(),
          nowMs: now(),
        });
        for (const session of deps.openSessions?.all() ?? []) {
          if (session.adapter.id === adapter.id) {
            session.refreshQuotaMetrics(snapshot, { error: null });
          }
        }
        return snapshot;
      } catch (error) {
        const detail = errorMessage(error);
        console.error(`[mux-harness] ${rpcName} (${adapter.id}) failed: ${detail}`);
        const concise = conciseQuotaError(error);
        for (const session of deps.openSessions?.all() ?? []) {
          if (session.adapter.id === adapter.id) {
            session.refreshQuotaMetrics(null, { error: concise });
          }
        }
        throw error;
      } finally {
        quotaRefreshInFlight.delete(adapter.id);
      }
    })();
    quotaRefreshInFlight.set(adapter.id, run);
    return run;
  };

  server.handle(muxQuotaRefreshRpc, async ({ adapterId }) => {
    if (adapterId !== undefined) {
      const adapter = resolver.byId(adapterId);
      if (!adapter) throw new Error(`Unknown harness adapter "${adapterId}".`);
      if (!adapter.refreshQuota) {
        throw new Error(`Harness "${adapter.label}" does not support manual quota refresh.`);
      }
      return runQuotaRefresh(adapter, muxQuotaRefreshRpc.name);
    }
    const refreshable = deps.harnesses.filter((candidate) => typeof candidate.refreshQuota === "function");
    if (refreshable.length === 0) {
      throw new Error("No registered harness supports manual quota refresh.");
    }
    if (refreshable.length > 1) {
      throw new Error(
        `Multiple harnesses support manual quota refresh (${refreshable.map((a) => a.id).join(", ")}); specify adapterId.`,
      );
    }
    return runQuotaRefresh(refreshable[0]!, muxQuotaRefreshRpc.name);
  });

  for (const legacyRpc of legacyQuotaRefreshRpcs) {
    server.handle(legacyRpc, async () => {
      const adapter = deps.harnesses.find((candidate) => candidate.legacyQuotaRefreshRpc === legacyRpc.name);
      if (!adapter || !adapter.refreshQuota) {
        throw new Error(`No harness supporting manual quota refresh is registered for "${legacyRpc.name}".`);
      }
      return runQuotaRefresh(adapter, legacyRpc.name);
    });
  }
}
