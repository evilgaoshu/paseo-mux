import type { PluginServerContext } from "@getpaseo/plugin/server";
import { harnesses } from "./server/harness/registry.js";
import { createResolver } from "./server/harness/resolve.js";
import { createHerdrProvider } from "./server/provider.js";
import { registerManagementRpcs } from "./server/rpc.js";
import { BoundSessions, OpenSessions } from "./server/bound-sessions.js";
import { resolveTarget } from "./server/herdr/target.js";
import { createCompositeBackend } from "./server/backend/composite.js";
import { createHerdrCoreClient, hcAttachArgs, type HerdrCoreClient } from "./server/herdr-core/client.js";
import { createRexClient, rexFocusArgs, type RexClient } from "./server/rex/client.js";
import { createTmuxClient, tmuxAttachArgs } from "./server/tmux/client.js";
import { PaseoHost } from "./server/host.js";
import { herdrDensitySettings, herdrNoticeSettings, herdrSettings, herdrViewSettings, isHarnessEnabled, type HarnessSettingKey } from "./shared/settings.js";
import { createShellEpochCache } from "./server/shell-epoch-cache.js";
import { cleanupHooksIfPluginRemoved } from "./server/uninstall-cleanup.js";

/** How often the plugin samples backends to stamp agent state changes. */
const STATE_POLL_MS = 5000;
/** Synthetic scope key for paneClaims when running modern multi-backend mode (herdr-core + Rex + tmux). */
const MULTI_BACKEND_SCOPE = "multi-backend";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(herdrSettings);
  server.registerSettings(herdrViewSettings);
  server.registerSettings(herdrDensitySettings);
  server.registerSettings(herdrNoticeSettings);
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
  // The enable epoch of the shell gate: the settings UI stores a new one on every move of "Allow shell input".
  const shellGate = createShellEpochCache(settings);
  const tmuxClient = createTmuxClient();
  let cachedHcKey: string | null = null;
  let cachedHcClient: HerdrCoreClient | null = null;
  const herdrCoreFor = (socketSetting: string): HerdrCoreClient => {
    const trimmed = socketSetting.trim();
    if (cachedHcClient && cachedHcKey === trimmed) return cachedHcClient;
    cachedHcKey = trimmed;
    cachedHcClient = createHerdrCoreClient({
      ...(trimmed ? { socketPath: trimmed } : {}),
      env,
    });
    return cachedHcClient;
  };
  let cachedRexKey: string | null = null;
  let cachedRexClient: RexClient | null = null;
  const rexFor = (rexBinSetting: string): RexClient => {
    const trimmed = rexBinSetting.trim();
    if (cachedRexClient && cachedRexKey === trimmed) return cachedRexClient;
    cachedRexKey = trimmed;
    cachedRexClient = createRexClient({
      ...(trimmed ? { rexBin: trimmed } : {}),
      env,
    });
    return cachedRexClient;
  };
  const readTarget = async () => {
    const values = await readSettings();
    const resolved = resolveTarget({ herdrSocketPath: "", herdrSession: "" }, env);
    return {
      target: { ...resolved, herdrSession: null, autoStart: false, autoStartDisabledReason: null },
      piEnabled: values.enablePi,
      backendMode: values.backendMode,
      herdrCoreSocketPath: values.herdrCoreSocketPath,
      rexBin: values.rexBin,
      enabled: (adapterId: string) => harnessEnabled(values, adapterId),
    };
  };
  const socketPath = async () => MULTI_BACKEND_SCOPE;
  const createClient = async () => {
    const { backendMode, herdrCoreSocketPath, rexBin } = await readTarget();
    const useHerdrCore = backendMode === "auto" || backendMode === "herdr-core";
    const useRex = backendMode === "auto" || backendMode === "rex";
    const useTmux = backendMode === "auto" || backendMode === "tmux";
    return createCompositeBackend({
      mode: backendMode,
      herdrCore: useHerdrCore ? herdrCoreFor(herdrCoreSocketPath) : null,
      rex: useRex ? rexFor(rexBin) : null,
      tmux: useTmux ? tmuxClient : null,
    });
  };
  const boundSessions = new BoundSessions();
  const openSessions = new OpenSessions();
  // Paseo gives every hook the plugin's one PaseoApi, which stays valid until the plugin stops. Provider code has no
  // other way to reach it, so capture it from the first hook that fires. Our own cards fire permission_requested.
  const host = new PaseoHost();
  for (const name of ["agent.permission_requested", "agent.turn_started", "agent.created"] as const) {
    server.on(name, (_event, context) => { host.capture(context.paseo); });
  }
  for (const adapter of harnesses) {
    server.registerProvider(createHerdrProvider(adapter, socketPath, {
      createClient,
      ignoreDraftControlsProbe: true,
      getHerdrSession: () => null,
      isEnabled: async () => harnessEnabled(await readSettings(), adapter.id),
      shellEpoch: shellGate.read,
      shellEpochNow: shellGate.now,
      resolver,
      boundSessions,
      openSessions,
      getPaseo: () => host.get(),
    }));
  }
  const stopRpcs = registerManagementRpcs(server, {
    statePollMs: STATE_POLL_MS,
    readTarget,
    shellEpoch: shellGate.read,
    ensureReady: async (target) => ({ target, version: "multi-backend", autoStarted: false }),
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
    shellGate.stop();
    stopRpcs();
    if (!env.VITEST) cleanupHooksIfPluginRemoved({ env });
  };
}
