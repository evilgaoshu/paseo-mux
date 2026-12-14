import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxCompanionRpc, muxQuotaRefreshRpc, legacyQuotaRefreshRpcs, type CompanionReloadResult, type CompanionStatus, type MuxCompanionResult } from "../shared/rpc.js";
import { remoteHostOf } from "../shared/remote.js";
import { PaneProcessInfoResultSchema } from "./backend/protocol.js";
import { listPaneTargets } from "./backend/targets.js";
import { sessionRefOf } from "./binding.js";
import type { HarnessAdapter, QuotaSnapshot } from "./harness/types.js";
import type { ManagementContext } from "./rpc-context.js";
import { FACTS_DEADLINE_MS } from "./rpc-probes.js";
import { errorMessage, withDeadline } from "./rpc-support.js";

const RELOAD_TIMEOUT_MS = 8_000;

async function reloadCompanionTarget(
  { deps, backend }: Pick<ManagementContext, "deps" | "backend">,
  adapter: HarnessAdapter,
  target: { terminalId: string; paneId: string },
): Promise<CompanionReloadResult> {
  if (remoteHostOf(target.terminalId) ?? remoteHostOf(target.paneId)) {
    return { status: "skipped", reason: "Remote panes cannot be reloaded locally." };
  }
  if (!adapter.reloadCompanion) {
    return { status: "skipped", reason: "This agent does not support automatic companion reload." };
  }
  try {
    const { backendMode } = await deps.readSettings();
    const active = await backend.resolve(backendMode, { recheckUnavailable: true });
    const agents = await listPaneTargets(active.req);
    const agent = agents.find((candidate) => candidate.terminal_id === target.terminalId)
      ?? agents.find((candidate) => candidate.pane_id === target.paneId);
    if (!agent) {
      return { status: "skipped", reason: "The agent is no longer running." };
    }
    if (remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id)) {
      return { status: "skipped", reason: "Remote panes cannot be reloaded locally." };
    }
    if (!agent.agent || !adapter.nativeKinds.includes(agent.agent)) {
      return { status: "skipped", reason: "The pane is no longer running a matching agent." };
    }
    if (agent.agent_status !== "idle" && agent.agent_status !== "done") {
      return {
        status: "skipped",
        reason: agent.agent_status === "blocked" ? "Agent needs attention in its terminal." : "Agent is currently working.",
      };
    }
    const rawProc = await active.req("pane.process_info", { pane_id: agent.pane_id });
    const proc = PaneProcessInfoResultSchema.parse(rawProc).process_info;
    const pid = proc.foreground_process_group_id;
    if (!pid || !Number.isSafeInteger(pid) || pid <= 0 || !adapter.isOccupant(proc)) {
      return { status: "skipped", reason: "Could not verify the running agent process." };
    }
    return await adapter.reloadCompanion(
      { terminalId: agent.terminal_id, paneId: agent.pane_id, pid, ref: sessionRefOf(agent) },
      {
        request: active.req,
        ...(active.capabilities ? { capabilities: active.capabilities } : {}),
        signal: AbortSignal.timeout(RELOAD_TIMEOUT_MS),
      },
    );
  } catch (error) {
    return { status: "failed", reason: errorMessage(error) };
  }
}

export function registerCompanionRpc(server: Pick<PluginServerContext, "handle">, { deps, hostContext, backend, notifyOverviewDirty }: ManagementContext): void {
  server.handle(muxCompanionRpc, async ({ action, target }) => {
    const adapter = deps.harnesses.find((candidate) => candidate.companionStatus && candidate.installCompanion);
    if (!adapter) throw new Error("No enabled agent uses an input companion.");
    const ctx = hostContext();
    const status = action === "status" || action === "reload"
      ? await adapter.companionStatus!(ctx).catch((): CompanionStatus => ({ state: "unknown" }))
      : await adapter.installCompanion!(ctx, { replace: action === "replace" });
    const base: MuxCompanionResult = status.path === undefined ? { state: status.state } : { state: status.state, path: status.path };
    if (action === "status" || !target || status.state !== "current") {
      if (action !== "status") notifyOverviewDirty();
      return base;
    }
    const reload = await reloadCompanionTarget({ deps, backend }, adapter, target);
    if (reload.status === "reloaded") {
      // Reconcile any active session bound to this pane right away so an upgraded degraded chat
      // freezes and releases `paneClaims` before the client reopens it from Mux overview.
      const bound = (deps.openSessions?.all() ?? []).filter(
        (session) =>
          session.state.outcome === "active" &&
          (session.state.binding.terminalId === target.terminalId || session.state.paneId === target.paneId),
      );
      if (bound.length > 0) {
        await Promise.allSettled(bound.map((session) => withDeadline(session.live.reconcile(), FACTS_DEADLINE_MS)));
      }
    }
    notifyOverviewDirty();
    return { ...base, reload };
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
      if (!adapter?.refreshQuota) {
        throw new Error(`No harness supporting manual quota refresh is registered for "${legacyRpc.name}".`);
      }
      return runQuotaRefresh(adapter, legacyRpc.name);
    });
  }
}
