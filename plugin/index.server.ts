import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { FINISHED_UNSEEN_STATE_FILE } from "./shared/persisted-names.js";
import { defaultAgentProbes, harnesses } from "./server/harness/registry.js";
import { createResolver } from "./server/harness/resolve.js";
import { createMuxProvider } from "./server/provider.js";
import { registerManagementRpcs } from "./server/rpc.js";
import { BoundSessions, OpenSessions } from "./server/bound-sessions.js";
import { FinishedUnseenStore } from "./server/finished-unseen.js";
import { PendingSteerStore } from "./server/pending-steers.js";
import { pluginStateBase } from "./server/quota.js";
import { createCompositeBackend, type CompositeBackendClient, type PaneBackendClient } from "./server/backend/composite.js";
import { createHerdrCoreClient, hcAttachArgs, type HerdrCoreClient } from "./server/herdr-core/client.js";
import { createRexClient, rexFocusArgs, type RexClient } from "./server/rex/client.js";
import { createTmuxClient, tmuxAttachArgs } from "./server/tmux/client.js";
import { PaseoHost, type PaseoSessionApi } from "./server/host.js";
import { muxSettings, isHarnessEnabled, type BackendMode, type HarnessSettingKey } from "./shared/settings.js";
import { cleanupHooksIfPluginRemoved } from "./server/uninstall-cleanup.js";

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
  const readSettings = async () => {
    const state = await settings.read();
    if (state.status === "invalid") throw new Error(state.error);
    return state.values;
  };
  const tmuxClient = createTmuxClient({ probes: defaultAgentProbes });
  // A replaced or disabled client is retired, not disposed: an open chat pins the backend client it opened on and keeps
  // using it after a settings change (P3.7A, see provider.ts), so disposing it would silently break that chat. A
  // retired client's only long-lived resources are subscriptions owned by such chats (closed when the chat closes);
  // once nothing references it, it is garbage collected. Whatever is still alive is disposed when the plugin stops.
  const retiredClients = new Set<WeakRef<HerdrCoreClient | RexClient>>();
  const retire = (client: HerdrCoreClient | RexClient) => {
    for (const ref of retiredClients) if (!ref.deref()) retiredClients.delete(ref);
    retiredClients.add(new WeakRef(client));
  };
  let cachedHcKey: string | null = null;
  let cachedHcClient: HerdrCoreClient | null = null;
  const retireHc = () => {
    if (!cachedHcClient) return;
    retire(cachedHcClient);
    cachedHcClient = null;
    cachedHcKey = null;
  };
  const herdrCoreFor = (socketSetting: string): HerdrCoreClient => {
    const trimmed = socketSetting.trim();
    if (cachedHcClient && cachedHcKey === trimmed) return cachedHcClient;
    retireHc();
    cachedHcKey = trimmed;
    cachedHcClient = createHerdrCoreClient({
      ...(trimmed ? { socketPath: trimmed } : {}),
      env,
      probes: defaultAgentProbes,
    });
    return cachedHcClient;
  };
  let cachedRexKey: string | null = null;
  let cachedRexClient: RexClient | null = null;
  const retireRex = () => {
    if (!cachedRexClient) return;
    retire(cachedRexClient);
    cachedRexClient = null;
    cachedRexKey = null;
  };
  const rexFor = (rexBinSetting: string): RexClient => {
    const trimmed = rexBinSetting.trim();
    if (cachedRexClient && cachedRexKey === trimmed) return cachedRexClient;
    retireRex();
    cachedRexKey = trimmed;
    cachedRexClient = createRexClient({
      ...(trimmed ? { rexBin: trimmed } : {}),
      env,
      probes: defaultAgentProbes,
    });
    return cachedRexClient;
  };
  const readBackendSettings = async () => {
    const values = await readSettings();
    if (values.backendMode !== "auto" && values.backendMode !== "herdr-core") retireHc();
    if (values.backendMode !== "auto" && values.backendMode !== "rex") retireRex();
    return {
      piEnabled: values.enablePi,
      backendMode: values.backendMode,
      defaultLaunchBackend: values.defaultLaunchBackend,
      herdrCoreSocketPath: values.herdrCoreSocketPath,
      rexBin: values.rexBin,
      enabled: (adapterId: string) => harnessEnabled(values, adapterId),
    };
  };
  const socketPath = async () => MULTI_BACKEND_SCOPE;
  let cachedComposite: {
    mode: BackendMode;
    herdrCore: HerdrCoreClient | null;
    rex: RexClient | null;
    tmux: PaneBackendClient | null;
    client: CompositeBackendClient;
  } | null = null;
  const createClient = async () => {
    const { backendMode, herdrCoreSocketPath, rexBin } = await readBackendSettings();
    const useHerdrCore = backendMode === "auto" || backendMode === "herdr-core";
    const useRex = backendMode === "auto" || backendMode === "rex";
    const useTmux = backendMode === "auto" || backendMode === "tmux";
    const herdrCore = useHerdrCore ? herdrCoreFor(herdrCoreSocketPath) : null;
    const rex = useRex ? rexFor(rexBin) : null;
    const tmux = useTmux ? tmuxClient : null;
    if (
      cachedComposite &&
      cachedComposite.mode === backendMode &&
      cachedComposite.herdrCore === herdrCore &&
      cachedComposite.rex === rex &&
      cachedComposite.tmux === tmux
    ) {
      return cachedComposite.client;
    }
    const client = createCompositeBackend({
      mode: backendMode,
      herdrCore,
      rex,
      tmux,
    });
    cachedComposite = { mode: backendMode, herdrCore, rex, tmux, client };
    return client;
  };
  const boundSessions = new BoundSessions();
  const openSessions = new OpenSessions();
  const finishedUnseenFilePath = env.VITEST
    ? undefined
    : join(pluginStateBase({ home: homedir(), env }), FINISHED_UNSEEN_STATE_FILE);
  const finishedUnseen = new FinishedUnseenStore(
    finishedUnseenFilePath ? { filePath: finishedUnseenFilePath } : {},
  );
  if (finishedUnseenFilePath) void finishedUnseen.load();
  const pendingSteers = new PendingSteerStore();
  // Paseo gives every hook and RPC handler the plugin's one PaseoApi, which stays valid until the plugin stops.
  // Provider code has no other way to reach it, so capture it from whichever fires first: our own cards fire
  // permission hooks, any agent's turn or creation fires the others, and the Mux screen calls our RPCs. Only
  // non-blocking hooks: a waiting hook (`agent.open.before`) would delay every agent open in Paseo. Sessions that
  // open before a capture keep their `agent.metadata.mux` write pending and retry (see metadata-mirror.ts).
  const host = new PaseoHost();
  const capture = async (_event: unknown, context: { paseo: PaseoSessionApi }) => { host.capture(context.paseo); };
  const captureArchive = async (event: { agent?: { id?: string } }, context: { paseo: PaseoSessionApi }) => {
    host.capture(context.paseo);
    if (typeof event?.agent?.id === "string" && event.agent.id) {
      host.noteArchived(event.agent.id);
      pendingSteers.clear(event.agent.id);
    }
  };
  const lifecycle = server as Partial<Pick<PluginServerContext, "addHook" | "on">>;
  if (typeof lifecycle.addHook === "function") {
    for (const name of ["agent.permission.before", "agent.turn.before", "agent.create.after"] as const) {
      lifecycle.addHook(name, capture);
    }
    lifecycle.addHook("agent.archive.after", captureArchive);
  } else if (typeof lifecycle.on === "function") {
    // Legacy fallback for hosts without addHook (Paseo < 0.15).
    for (const name of ["agent.permission_requested", "agent.turn_started", "agent.created"] as const) {
      lifecycle.on(name, capture);
    }
    lifecycle.on("agent.archived", captureArchive);
  }
  for (const adapter of harnesses) {
    server.registerProvider(createMuxProvider(adapter, socketPath, {
      createClient,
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
    }));
  }
  const rpcServer: Pick<PluginServerContext, "handle"> = {
    handle: ((contract: never, handler: (input: unknown, context: { paseo: PaseoSessionApi }) => unknown) =>
      server.handle(contract, ((input: unknown, context: { paseo: PaseoSessionApi }) => {
        host.capture(context.paseo);
        return handler(input, context);
      }) as never)) as unknown as PluginServerContext["handle"],
  };
  const stopRpcs = registerManagementRpcs(rpcServer, {
    statePollMs: STATE_POLL_MS,
    readSettings: readBackendSettings,
    herdrCoreClient: async () => herdrCoreFor((await readSettings()).herdrCoreSocketPath),
    hcAttachArgs,
    rexClient: async () => rexFor((await readSettings()).rexBin),
    rexFocusArgs,
    tmuxClient,
    tmuxAttachArgs,
    harnesses,
    boundSessions,
    openSessions,
    finishedUnseen,
    pendingSteers,
    resolver,
  });
  return () => {
    stopRpcs();
    retireHc();
    retireRex();
    for (const ref of retiredClients) ref.deref()?.dispose();
    retiredClients.clear();
    tmuxClient.dispose();
    cachedComposite = null;
    if (!env.VITEST) cleanupHooksIfPluginRemoved({ env });
  };
}
