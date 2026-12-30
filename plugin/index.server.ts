import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { FINISHED_UNSEEN_STATE_FILE } from "./shared/persisted-names.js";
import { sessionMatcher } from "./server/binding.js";
import { defaultAgentProbes, harnesses } from "./server/harness/registry.js";
import { createResolver } from "./server/harness/resolve.js";
import type { HarnessAdapter, HookApprovalRuntime } from "./server/harness/types.js";
import { HookDecisionBroker } from "./server/hook-decision-broker.js";
import { HookDecisionServer, STOP_CLOSE_GRACE_MS } from "./server/hook-decision-server.js";
import { createMuxProvider } from "./server/provider.js";
import { createRetiredProvider } from "./server/retired-provider.js";
import { registerManagementRpcs, DEFAULT_FIND_ON_PATH_TTL_MS } from "./server/rpc.js";
import { BoundSessions, OpenSessions } from "./server/bound-sessions.js";
import { FinishedUnseenStore } from "./server/finished-unseen.js";
import { SettledHeadStore } from "./server/settled-head-store.js";
import { PendingSteerStore } from "./server/pending-steers.js";
import { pluginStateBase } from "./server/quota.js";
import { createBackendRegistry } from "./server/backend-registry.js";
import { hcAttachArgs } from "./server/herdr-core/client.js";
import { resolveRexBin } from "./server/rex/transport.js";
import { rexFocusArgs } from "./server/rex/ids.js";
import { tmuxAttachArgs } from "./server/tmux/client.js";
import { ownPaseoOf, PaseoHost, type PaseoSessionApi } from "./server/host.js";
import { muxSettings, isHarnessEnabled, type HarnessSettingKey } from "./shared/settings.js";
import { cleanupHooksIfPluginRemoved } from "./server/uninstall-cleanup.js";
import { createLogger } from "./server/log.js";
import { observability } from "./server/observability.js";

const hookDecisionLog = createLogger("hook-decision");

/** How often the plugin samples backends to stamp agent state changes. */
const STATE_POLL_MS = 5000;
/** Synthetic scope key for paneClaims when running modern multi-backend mode (herdr-core + Rex + tmux). */
const MULTI_BACKEND_SCOPE = "multi-backend";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(muxSettings);
  const env = process.env;
  const home = homedir();
  const hookBroker = new HookDecisionBroker();
  const registry = createBackendRegistry({
    settings,
    env,
    probes: defaultAgentProbes,
  });
  const readSettings = () => registry.readSettings();
  const socketPath = async () => MULTI_BACKEND_SCOPE;
  const createClient = () => registry.getCompositeClient();
  const boundSessions = new BoundSessions();
  const openSessions = new OpenSessions();
  const finishedUnseenFilePath = env.VITEST
    ? undefined
    : join(pluginStateBase({ home, env }), FINISHED_UNSEEN_STATE_FILE);
  const finishedUnseen = new FinishedUnseenStore({
    sameSession: sessionMatcher(harnesses),
    ...(finishedUnseenFilePath ? { filePath: finishedUnseenFilePath } : {}),
  });
  if (finishedUnseenFilePath) void finishedUnseen.load();
  const settledHeads = env.VITEST ? undefined : new SettledHeadStore(pluginStateBase({ home, env }));
  const hookRuntimes = new Map<string, HookApprovalRuntime>();
  const runtimeHost = { home, env };
  const runtimeHarnesses: HarnessAdapter[] = harnesses.map((adapter) => {
    const runtime = adapter.createHookApprovalRuntime?.({
      broker: hookBroker,
      openSessions,
      hasActiveViewer: (terminalId, paseoAgentId) => finishedUnseen.hasActiveViewerLease(terminalId, paseoAgentId),
      onViewerLeaseChange: (listener) => finishedUnseen.onViewerLeaseChange(listener),
      getWaitSeconds: async () => (await readSettings()).hookApprovalWaitSeconds,
      host: runtimeHost,
    });
    if (!runtime) return adapter;
    hookRuntimes.set(adapter.id, runtime);
    return { ...adapter, ...runtime.approvalSupport };
  });
  // Adapter routing (F3): one resolver over every registered adapter, shared by providers, hooks and RPCs.
  const resolver = createResolver(runtimeHarnesses);
  const harnessEnabled = (values: Partial<Record<HarnessSettingKey, boolean>>, adapterId: string): boolean =>
    isHarnessEnabled(values, resolver.byId(adapterId)?.settingKey);
  const readBackendSettings = async () => {
    const values = await readSettings();
    return {
      piEnabled: values.enablePi,
      backendMode: values.backendMode,
      defaultLaunchBackend: values.defaultLaunchBackend,
      herdrCoreSocketPath: values.herdrCoreSocketPath,
      rexBin: values.rexBin,
      notificationsEnabled: values.notificationsEnabled,
      enabled: (adapterId: string) => harnessEnabled(values, adapterId),
    };
  };
  let disposed = false;
  const hookServer = new HookDecisionServer({
    env,
    home,
    onRequest: async (request, connection) => {
      const matched = resolver.select(request.agent);
      const runtime = matched ? hookRuntimes.get(matched.id) : undefined;
      if (!runtime) {
        observability.recordApprovalHookRequest();
        observability.recordApprovalHookFallback("unsupported_agent");
        hookDecisionLog.info("request_fallback", { reason: "unsupported_agent" });
        if (connection.isOpen && !connection.hasReplied) {
          await connection.send({ action: "fallback", reason: "unsupported_agent" }).catch(() => {});
        }
        return;
      }
      await runtime.handleRequest(request, connection);
    },
  });
  if (!env.VITEST || Boolean(env.PASEO_MUX_HOOK_SOCKET)) {
    void hookServer
      .start()
      .then(() => {
        if (disposed) return hookServer.stop();
      })
      .catch(() => undefined);
  }
  const pendingSteers = new PendingSteerStore({
    isActive: (agentId, owner) => openSessions.hasActive(agentId, owner),
  });
  // Paseo 0.23.0 has the plugin's own client from the start. Earlier Paseo gives every hook and RPC handler the
  // plugin's one PaseoApi, so capture it from whichever fires first: our own cards fire permission hooks, any agent's
  // turn or creation fires the others, and the Mux screen calls our RPCs. Only non-blocking hooks: a waiting hook
  // (`agent.open.before`) would delay every agent open in Paseo. Sessions that open before a capture keep their
  // `agent.metadata.mux` write pending and retry (see metadata-mirror.ts).
  const host = new PaseoHost(ownPaseoOf(server));
  const overviewDirtyListeners = new Set<() => void>();
  const archiveListeners = new Set<(agentId: string) => void>();
  const notifyOverviewDirty = () => {
    for (const listener of [...overviewDirtyListeners]) {
      try {
        listener();
      } catch {
        // Ignore overview dirty listener failures inside Paseo hooks.
      }
    }
  };
  const capture = async (_event: unknown, context: { paseo: PaseoSessionApi }) => { host.capture(context.paseo); };
  const captureAndDirty = async (_event: unknown, context: { paseo: PaseoSessionApi }) => {
    host.capture(context.paseo);
    notifyOverviewDirty();
  };
  const captureArchive = async (event: { agent?: { id?: string } }, context: { paseo: PaseoSessionApi }) => {
    host.capture(context.paseo);
    if (typeof event?.agent?.id === "string" && event.agent.id) {
      host.noteArchived(event.agent.id);
      pendingSteers.clear(event.agent.id);
      for (const listener of [...archiveListeners]) {
        try {
          listener(event.agent.id);
        } catch {
          // Ignore archive listener failures inside Paseo hooks.
        }
      }
    }
    notifyOverviewDirty();
  };
  server.addHook("agent.permission.before", captureAndDirty);
  server.addHook("agent.turn.before", capture);
  server.addHook("agent.create.after", captureAndDirty);
  server.addHook("agent.archive.after", captureArchive);
  for (const adapter of runtimeHarnesses) {
    server.registerProvider(createMuxProvider(adapter, socketPath, {
      createClient,
      pinBackend: (backend) => registry.pin(backend),
      ignoreDraftControlsProbe: true,
      readLaunchSettings: async () => {
        const { backendMode, defaultLaunchBackend } = await readSettings();
        return { backendMode, defaultLaunchBackend };
      },
      isEnabled: async () => harnessEnabled(await readSettings(), adapter.id),
      isCompactTimelineEnabled: async () => (await readSettings()).compactTimeline,
      resolver,
      boundSessions,
      openSessions,
      finishedUnseen,
      ...(settledHeads ? { settledHeads } : {}),
      pendingSteers,
      getPaseo: () => host.get(),
      isAgentArchived: (agentId) => host.isArchived(agentId),
      onApprovalChange: notifyOverviewDirty,
      onSessionFreeze: notifyOverviewDirty,
      onOverlayChange: notifyOverviewDirty,
    }));
  }
  server.registerProvider(createRetiredProvider());
  const rpcServer: Pick<PluginServerContext, "handle"> = {
    handle: ((contract: never, handler: (input: unknown, context: { paseo: PaseoSessionApi }) => unknown) =>
      server.handle(contract, ((input: unknown, context: { paseo: PaseoSessionApi }) => {
        host.capture(context.paseo);
        return handler(input, context);
      }) as never)) as unknown as PluginServerContext["handle"],
  };
  let cachedRexBin: { key: string; value: string | null; fetchedAt: number } | null = null;
  const clearCachedRexBin = registry.onInvalidate(() => {
    cachedRexBin = null;
  });
  const findRex = async (rexBin?: string): Promise<string | null> => {
    const key = rexBin?.trim() ?? "";
    const nowMs = Date.now();
    if (
      cachedRexBin &&
      cachedRexBin.key === key &&
      nowMs - cachedRexBin.fetchedAt >= 0 &&
      nowMs - cachedRexBin.fetchedAt < DEFAULT_FIND_ON_PATH_TTL_MS
    ) {
      return cachedRexBin.value;
    }
    const resolved = await resolveRexBin({ rexBin: key || undefined, env });
    cachedRexBin = { key, value: resolved, fetchedAt: Date.now() };
    return resolved;
  };
  const stopRpcs = registerManagementRpcs(rpcServer, {
    statePollMs: STATE_POLL_MS,
    longLivedPaseo: () => host.get(),
    readSettings: readBackendSettings,
    herdrCoreClient: () => registry.getHerdrCoreClient(),
    hcAttachArgs,
    rexClient: () => registry.getRexClient(),
    findRex,
    rexFocusArgs,
    tmuxClient: () => registry.getTmuxClient(),
    tmuxAttachArgs,
    readHookDecisionStats: () => hookBroker.stats(),
    readObservabilityDiagnostics: (live) =>
      observability.snapshot({
        ...live,
        sessions: live?.sessions ?? openSessions.sessionCounts(),
      }),
    subscribeBackendInvalidation: (listener) => registry.onInvalidate(listener),
    subscribeSettingsChange: (listener) => registry.onSettingsChange(listener),
    subscribeOverviewDirty: (listener) => {
      overviewDirtyListeners.add(listener);
      return () => {
        overviewDirtyListeners.delete(listener);
      };
    },
    subscribeAgentArchived: (listener) => {
      archiveListeners.add(listener);
      return () => {
        archiveListeners.delete(listener);
      };
    },
    harnesses: runtimeHarnesses,
    boundSessions,
    openSessions,
    finishedUnseen,
    notifications: server.notifications,
    pendingSteers,
    resolver,
  });
  return () => {
    disposed = true;
    host.dispose();
    clearCachedRexBin();
    stopRpcs();
    for (const runtime of hookRuntimes.values()) {
      try {
        runtime.stop?.();
      } catch {
        // Isolate runtime teardown failures during plugin unload.
      }
    }
    void Promise.race([
      hookBroker.stop("server_stopping").catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_CLOSE_GRACE_MS);
        timer.unref?.();
      }),
    ]).finally(() => {
      void hookServer.stop().catch(() => undefined);
    });
    registry.stop();
    if (!env.VITEST) cleanupHooksIfPluginRemoved({ env });
  };
}
