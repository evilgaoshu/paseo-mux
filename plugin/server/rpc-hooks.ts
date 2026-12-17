import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxHooksRpc, type MuxHooksOutput } from "../shared/session-hooks.js";
import { probeCliVersions } from "./cli-versions.js";
import type { HarnessAdapter } from "./harness/types.js";
import { inspectHooksStatus, installHooks, removeHooks } from "./hooks-installer-core.mjs";
import type { ManagementContext } from "./rpc-context.js";

export interface HooksRpcContext {
  deps: Pick<ManagementContext["deps"], "harnesses" | "env" | "cliVersions">;
  home: () => string;
  now: () => number;
  notifyOverviewDirty?: () => void;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

async function resolveAgentCliVersions(ctx: HooksRpcContext): Promise<Record<string, string | null>> {
  if (ctx.deps.cliVersions) {
    const probed = await ctx.deps.cliVersions().catch(() => null);
    return probed?.agents ? { ...probed.agents } : {};
  }
  const agents = ctx.deps.harnesses
    .filter(
      (adapter): adapter is HarnessAdapter & { cliVersion: NonNullable<HarnessAdapter["cliVersion"]> } =>
        Boolean(adapter.cliVersion),
    )
    .map((adapter) => ({
      id: adapter.id,
      command: adapter.cliVersion.command,
      args: adapter.cliVersion.args,
      ...(adapter.cliVersion.fallbackArgs ? { fallbackArgs: adapter.cliVersion.fallbackArgs } : {}),
    }));
  const probed = await probeCliVersions({
    env: ctx.deps.env,
    home: ctx.home(),
    agents,
    agentsOnly: true,
    now: ctx.now,
  }).catch(() => null);
  return probed?.agents ? { ...probed.agents } : {};
}

/** Register the `mux.hooks` RPC for inspecting, installing, and removing optional session hooks. */
export function registerHooksRpc(server: Pick<PluginServerContext, "handle">, ctx: HooksRpcContext): void {
  server.handle(muxHooksRpc, async ({ action, targets }): Promise<MuxHooksOutput> => {
    const env = ctx.deps.env ?? process.env;
    const home = ctx.home();
    const cliVersions = await resolveAgentCliVersions(ctx);

    if (action === "status") {
      const status = inspectHooksStatus({
        env,
        home,
        cliVersions,
        skipVersionDetect: true,
        ...(targets !== undefined ? { targets } : {}),
      });
      return {
        ok: true,
        action: "status",
        summary: status.summary,
        agents: status.agents,
        installFiles: status.installFiles,
        removeFiles: status.removeFiles,
        results: [],
        notices: status.notices,
      };
    }

    if (action === "install") {
      const res = installHooks({
        env,
        home,
        cliVersions,
        skipVersionDetect: true,
        optional: true,
        ...(targets !== undefined ? { targets } : {}),
      });
      ctx.notifyOverviewDirty?.();
      const after = inspectHooksStatus({
        env,
        home,
        cliVersions,
        skipVersionDetect: true,
      });
      return {
        ok: res.ok,
        action: "install",
        summary: res.summary,
        agents: after.agents,
        installFiles: after.installFiles,
        removeFiles: after.removeFiles,
        results: res.results,
        notices: dedupeStrings([...res.notices, ...after.notices]),
      };
    }

    const res = removeHooks({
      env,
      home,
      optional: true,
      stateCleanupScope: "hooks",
      ...(targets !== undefined ? { targets } : {}),
    });
    ctx.notifyOverviewDirty?.();
    const after = inspectHooksStatus({
      env,
      home,
      cliVersions,
      skipVersionDetect: true,
    });
    return {
      ok: res.ok,
      action: "remove",
      summary: res.summary,
      agents: after.agents,
      installFiles: after.installFiles,
      removeFiles: after.removeFiles,
      results: res.results,
      notices: dedupeStrings([...res.notices, ...after.notices]),
    };
  });
}
