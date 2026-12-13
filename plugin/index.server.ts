import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { FINISHED_UNSEEN_STATE_FILE } from "./shared/persisted-names.js";
import { defaultAgentProbes, harnesses } from "./server/harness/registry.js";
import { createResolver } from "./server/harness/resolve.js";
import { createMuxProvider } from "./server/provider.js";
import { registerManagementRpcs, DEFAULT_FIND_ON_PATH_TTL_MS } from "./server/rpc.js";
import { BoundSessions, OpenSessions } from "./server/bound-sessions.js";
import { FinishedUnseenStore } from "./server/finished-unseen.js";
import { PendingSteerStore } from "./server/pending-steers.js";
import { pluginStateBase } from "./server/quota.js";
import { createBackendRegistry } from "./server/backend-registry.js";
import { hcAttachArgs } from "./server/herdr-core/client.js";
import { resolveRexBin, rexFocusArgs } from "./server/rex/client.js";
import { tmuxAttachArgs } from "./server/tmux/client.js";
import { PaseoHost, type PaseoSessionApi } from "./server/host.js";
import { muxSettings, isHarnessEnabled, type HarnessSettingKey } from "./shared/settings.js";
import { cleanupHooksIfPluginRemoved } from "./server/uninstall-cleanup.js";
import { observability } from "./server/observability.js";

/** How often the plugin samples backends to stamp agent state changes. */
const STATE_POLL_MS = 5000;
/** Synthetic scope key for paneClaims when running modern multi-backend mode (herdr-core + Rex + tmux). */
const MULTI_BACKEND_SCOPE = "multi-backend";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(muxSettings);
  const env = process.env;
  // Adapter routing (F3): one resolver over every registered adapter, shared by providers and RPCs.
  const resolver = createResolver(harnesses);
  const harnessEnabled = (values: Partial<Record<HarnessSettingKey, boolean>>, adapterId: string): boolean =>
    isHarnessEnabled(values, resolver.byId(adapterId)?.settingKey);
  const registry = createBackendRegistry({
    settings,
    env,
    probes: defaultAgentProbes,
  });
  const readSettings = () => registry.readSettings();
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
  const socketPath = async () => MULTI_BACKEND_SCOPE;
  const createClient = () => registry.getCompositeClient();
  const boundSessions = new BoundSessions();
  const openSessions = new OpenSessions();
  const finishedUnseenFilePath = env.VITEST
    ? undefined
    : join(pluginStateBase({ home: homedir(), env }), FINISHED_UNSEEN_STATE_FILE);
  const finishedUnseen = new FinishedUnseenStore(
    finishedUnseenFilePath ? { filePath: finishedUnseenFilePath } : {},
  );
  if (finishedUnseenFilePath) void finishedUnseen.load();
  const pendingSteers = new PendingSteerStore({
    isActive: (agentId, owner) => openSessions.hasActive(agentId, owner),
  });
  // Paseo gives every hook and RPC handler the plugin's one PaseoApi, which stays valid until the plugin stops.
  // Provider code has no other way to reach it, so capture it from whichever fires first: our own cards fire
  // permission hooks, any agent's turn or creation fires the others, and the Mux screen calls our RPCs. Only
  // non-blocking hooks: a waiting hook (`agent.open.before`) would delay every agent open in Paseo. Sessions that
  // open before a capture keep their `agent.metadata.mux` write pending and retry (see metadata-mirror.ts).
  const host = new PaseoHost();
  const overviewDirtyListeners = new Set<() => void>();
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
    }
    notifyOverviewDirty();
  };
  server.addHook("agent.permission.before", captureAndDirty);
  server.addHook("agent.turn.before", capture);
  server.addHook("agent.create.after", captureAndDirty);
  server.addHook("agent.archive.after", captureArchive);
  for (const adapter of harnesses) {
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
      pendingSteers,
      getPaseo: () => host.get(),
      isAgentArchived: (agentId) => host.isArchived(agentId),
      onApprovalChange: notifyOverviewDirty,
    }));
  }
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
    readSettings: readBackendSettings,
    herdrCoreClient: () => registry.getHerdrCoreClient(),
    hcAttachArgs,
    rexClient: () => registry.getRexClient(),
    findRex,
    rexFocusArgs,
    tmuxClient: () => registry.getTmuxClient(),
    tmuxAttachArgs,
    readHookStatusComparison: () => registry.getHookStatusComparison(),
    log: env.VITEST ? undefined : (message) => console.log(message),
    readObservabilityDiagnostics: () => observability.snapshot(),
    subscribeBackendInvalidation: (listener) => registry.onInvalidate(listener),
    subscribeSettingsChange: (listener) => registry.onSettingsChange(listener),
    subscribeOverviewDirty: (listener) => {
      overviewDirtyListeners.add(listener);
      return () => {
        overviewDirtyListeners.delete(listener);
      };
    },
    harnesses,
    boundSessions,
    openSessions,
    finishedUnseen,
    notifications: server.notifications,
    pendingSteers,
    resolver,
  });
  return () => {
    clearCachedRexBin();
    stopRpcs();
    registry.stop();
    if (!env.VITEST) cleanupHooksIfPluginRemoved({ env });
  };
}
