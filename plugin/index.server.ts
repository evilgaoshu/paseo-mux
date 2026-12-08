import type { PluginServerContext } from "@getpaseo/plugin/server";
import { defaultAgentProbes, harnesses } from "./server/harness/registry.js";
import { createResolver } from "./server/harness/resolve.js";
import { createMuxProvider } from "./server/provider.js";
import { registerManagementRpcs } from "./server/rpc.js";
import { BoundSessions, OpenSessions } from "./server/bound-sessions.js";
import { createCompositeBackend, type CompositeBackendClient, type PaneBackendClient } from "./server/backend/composite.js";
import { createHerdrCoreClient, hcAttachArgs, type HerdrCoreClient } from "./server/herdr-core/client.js";
import { createRexClient, rexFocusArgs, type RexClient } from "./server/rex/client.js";
import { createTmuxClient, tmuxAttachArgs } from "./server/tmux/client.js";
import { PaseoHost } from "./server/host.js";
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
  // Paseo gives every hook the plugin's one PaseoApi, which stays valid until the plugin stops. Provider code has no
  // other way to reach it, so capture it from the first hook that fires. `agent.open.before` runs before any session
  // opens, ensuring `getPaseo()` is already available when activation mirrors metadata.
  const host = new PaseoHost();
  server.addHook("agent.open.before", async ({ request }, context) => {
    host.capture(context.paseo);
    return request;
  });
  server.addHook("agent.permission.before", async (_event, context) => { host.capture(context.paseo); });
  server.addHook("agent.turn.before", async (_event, context) => { host.capture(context.paseo); });
  server.addHook("agent.create.after", async (_event, context) => { host.capture(context.paseo); });
  for (const adapter of harnesses) {
    server.registerProvider(createMuxProvider(adapter, socketPath, {
      createClient,
      ignoreDraftControlsProbe: true,
      isEnabled: async () => harnessEnabled(await readSettings(), adapter.id),
      resolver,
      boundSessions,
      openSessions,
      getPaseo: () => host.get(),
    }));
  }
  const stopRpcs = registerManagementRpcs(server, {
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
