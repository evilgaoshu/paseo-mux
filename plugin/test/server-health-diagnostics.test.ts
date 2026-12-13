import { afterEach, describe, expect, it } from "vitest";
import { createCompositeBackend, type PaneBackendClient } from "../server/backend/composite.js";
import { BackendError } from "../server/backend/types.js";
import type { IntegrationInfo } from "../server/backend/protocol.js";
import { createActiveBackendResolver } from "../server/rpc-backend.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import { diagnosticsSchema, muxDiagnosticsRpc, muxOverviewRpc, type Diagnostics, type MuxOverview } from "../shared/rpc.js";
import type { BackendMode, LaunchBackend } from "../shared/settings.js";
import { mockBackendRequest } from "./fake-backend.js";

function makeClient(handlers: {
  ping?: () => Promise<{ type: "pong"; version: string; protocol: number; capabilities?: Record<string, unknown> }>;
  request?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  integrations?: IntegrationInfo[] | (() => Promise<IntegrationInfo[]>);
}): PaneBackendClient {
  const getIntegrations = async () => {
    if (!handlers.integrations) throw new Error("integration.list unavailable");
    const list = typeof handlers.integrations === "function" ? await handlers.integrations() : handlers.integrations;
    return { type: "integration_list" as const, integrations: list };
  };
  const req = async (method: string, params?: Record<string, unknown>) => {
    if (method === "ping" && handlers.ping) return handlers.ping();
    if (method === "integration.list") return getIntegrations();
    if (handlers.request) return handlers.request(method, params);
    if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
    if (method === "tab.list") return { type: "tab_list", tabs: [] };
    if (method === "pane.list") return { type: "pane_list", panes: [] };
    if (method === "agent.list") return { type: "agent_list", agents: [] };
    throw new Error(`unhandled ${method}`);
  };
  return {
    request: mockBackendRequest(req),
    ping: handlers.ping ?? (async () => ({ type: "pong", version: "1.0.0", protocol: 1 })),
    integrationList: getIntegrations,
    subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
  };
}

const noChats = {
  agents: {
    list: async () => ({
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    }),
  },
};

function makeIntegration(
  target: string,
  state: IntegrationInfo["state"],
  available = true,
): IntegrationInfo {
  return { target, label: target, command: target, available, state };
}

describe("CompositeBackendClient structured health classification", () => {
  it("maps only structured BackendError.healthReason and never string-matches error messages", async () => {
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: makeClient({
        ping: async () => {
          throw new BackendError("hc_not_running", "daemon stopped", { healthReason: "not_running" });
        },
      }),
      rex: makeClient({
        ping: async () => {
          throw new BackendError("rex_missing", "binary missing", { healthReason: "not_installed" });
        },
      }),
      tmux: makeClient({
        // Plain Error with misleading words MUST map to "failed", never "not_installed" / "not_running".
        ping: async () => {
          throw new Error("ENOENT not installed: server not running");
        },
      }),
    });

    const health = await composite.checkHealth({ force: true });
    expect(health.herdrCore).toMatchObject({
      enabled: true,
      available: false,
      reason: "not_running",
      configured: false,
      wasAvailable: false,
    });
    expect(health.rex).toMatchObject({
      enabled: true,
      available: false,
      reason: "not_installed",
      configured: false,
      wasAvailable: false,
    });
    expect(health.tmux).toMatchObject({
      enabled: true,
      available: false,
      reason: "failed",
      configured: false,
      wasAvailable: false,
    });

    // A BackendError without healthReason also falls back to "failed" regardless of its message/code.
    const noReasonComposite = createCompositeBackend({
      mode: "tmux",
      tmux: makeClient({
        ping: async () => {
          throw new BackendError("not_installed", "tmux not installed");
        },
      }),
    });
    const noReasonHealth = await noReasonComposite.checkHealth({ force: true });
    expect(noReasonHealth.tmux).toMatchObject({
      enabled: true,
      available: false,
      reason: "failed",
      configured: true,
      wasAvailable: false,
    });
  });

  it("ranks integration states as current > outdated > not_installed > unknown during merge", async () => {
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: makeClient({
        integrations: [
          makeIntegration("claude", "unknown", true),
          makeIntegration("codex", "outdated", true),
          makeIntegration("pi", "not_installed", false),
        ],
      }),
      rex: makeClient({
        integrations: [
          makeIntegration("claude", "not_installed", true),
          makeIntegration("codex", "current", true),
          makeIntegration("pi", "unknown", true),
        ],
      }),
      tmux: makeClient({
        integrations: [
          makeIntegration("claude", "unknown", true),
          makeIntegration("pi", "not_installed", true),
        ],
      }),
    });

    const listed = await composite.integrationList();
    const byTarget = Object.fromEntries(listed.integrations.map((i) => [i.target, { state: i.state, available: i.available }]));
    expect(byTarget).toEqual({
      claude: { state: "not_installed", available: true },
      codex: { state: "current", available: true },
      pi: { state: "not_installed", available: true },
    });
  });

  it("does not mark an offline backend as wasAvailable just because local integration.list succeeded", async () => {
    const everAvailable = new Set<"herdr-core" | "rex" | "tmux">();
    const composite = createCompositeBackend({
      mode: "auto",
      everAvailable,
      herdrCore: makeClient({
        ping: async () => {
          throw new BackendError("not_running", "hc down", { healthReason: "not_running" });
        },
        integrations: [makeIntegration("claude", "current", true)],
      }),
      tmux: makeClient({
        ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
        integrations: [makeIntegration("claude", "current", true)],
      }),
    });

    await composite.integrationList();
    const health = await composite.checkHealth({ force: true });
    expect(health.herdrCore).toMatchObject({ available: false, reason: "not_running", wasAvailable: false });
    expect(health.tmux).toMatchObject({ available: true, reason: "ready", wasAvailable: true });
  });
});

describe("ActiveBackendResolver configured and wasAvailable lifecycle", () => {
  it("tracks wasAvailable across outages and resolver.reset() within the same plugin run", async () => {
    let clock = 10_000;
    let hcOnline = true;
    const hcClient = makeClient({
      ping: async () => {
        if (!hcOnline) {
          throw new BackendError("hc_down", "socket vanished", { healthReason: "not_running" });
        }
        return { type: "pong", version: "0.2.0", protocol: 1, capabilities: { terminals: 1 } };
      },
    });
    const tmuxClient = makeClient({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1, capabilities: { sessions: 1 } }),
    });

    const resolver = createActiveBackendResolver(
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
        harnesses,
        herdrCoreClient: hcClient,
        tmuxClient,
        healthCacheTtlMs: 10_000,
        env: {},
      },
      () => clock,
    );

    const first = await resolver.resolve("auto");
    expect(first.backends?.herdrCore).toMatchObject({
      enabled: true,
      available: true,
      reason: "ready",
      wasAvailable: true,
    });

    // Backend later disappears AND composite is reset (e.g. settings invalidation).
    hcOnline = false;
    resolver.reset();
    clock += 1_000;

    const afterReset = await resolver.resolve("auto");
    expect(afterReset.backends?.herdrCore).toMatchObject({
      enabled: true,
      available: false,
      reason: "not_running",
      wasAvailable: true,
    });
    expect(afterReset.backends?.tmux).toMatchObject({
      enabled: true,
      available: true,
      reason: "ready",
      wasAvailable: true,
    });
  });

  it("computes configured for single-backend mode, paths, defaultLaunchBackend, HC_SOCKET, and updates immediately on cached health", async () => {
    let clock = 50_000;
    let mode: BackendMode = "auto";
    let defaultLaunchBackend: LaunchBackend = "auto";
    let herdrCoreSocketPath = "";
    let rexBin = "";
    let env: Record<string, string | undefined> = {};

    const hcClient = makeClient({
      ping: async () => {
        throw new BackendError("hc_missing", "not installed", { healthReason: "not_installed" });
      },
    });
    const rexClient = makeClient({
      ping: async () => {
        throw new BackendError("rex_missing", "not installed", { healthReason: "not_installed" });
      },
    });
    const tmuxClient = makeClient({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1, capabilities: { sessions: 0 } }),
    });

    const makeResolver = () =>
      createActiveBackendResolver(
        {
          readSettings: async () => ({
            piEnabled: true,
            backendMode: mode,
            defaultLaunchBackend,
            herdrCoreSocketPath,
            rexBin,
          }),
          harnesses,
          herdrCoreClient: hcClient,
          rexClient,
          tmuxClient,
          healthCacheTtlMs: 10_000,
          env,
        },
        () => clock,
      );

    // 1. Auto mode with nothing explicitly configured -> all configured: false.
    const r1 = makeResolver();
    const resAuto = await r1.resolve("auto", {
      intent: { defaultLaunchBackend: "auto", herdrCoreSocketPath: "   ", rexBin: "" },
    });
    expect(resAuto.backends?.herdrCore?.configured).toBe(false);
    expect(resAuto.backends?.rex?.configured).toBe(false);
    expect(resAuto.backends?.tmux.configured).toBe(false);

    // 2. Within health cache TTL, changing defaultLaunchBackend / paths updates `configured` immediately.
    clock += 1_000;
    const resIntentUpdated = await r1.resolve("auto", {
      intent: { defaultLaunchBackend: "tmux", herdrCoreSocketPath: "/tmp/custom.sock", rexBin: "/usr/local/bin/rex" },
    });
    expect(resIntentUpdated.backends?.herdrCore).toMatchObject({
      reason: "not_installed",
      configured: true,
      wasAvailable: false,
    });
    expect(resIntentUpdated.backends?.rex).toMatchObject({
      reason: "not_installed",
      configured: true,
      wasAvailable: false,
    });
    expect(resIntentUpdated.backends?.tmux).toMatchObject({
      reason: "ready",
      configured: true,
      wasAvailable: true,
    });

    // 3. defaultLaunchBackend alone marks only the targeted backend in auto mode.
    clock += 1_000;
    const resDefaultRex = await r1.resolve("auto", {
      intent: { defaultLaunchBackend: "rex", herdrCoreSocketPath: "", rexBin: "" },
    });
    expect(resDefaultRex.backends?.herdrCore?.configured).toBe(false);
    expect(resDefaultRex.backends?.rex?.configured).toBe(true);
    expect(resDefaultRex.backends?.tmux.configured).toBe(false);

    // 4. Single-backend mode marks that backend configured: true and leaves disabled backends clean.
    mode = "tmux";
    const resSingle = await r1.resolve("tmux", { intent: { defaultLaunchBackend: "auto" } });
    expect(resSingle.backends?.tmux).toMatchObject({ enabled: true, available: true, configured: true });
    expect(resSingle.backends?.herdrCore).toEqual({ enabled: false, available: false, version: null, terminals: 0, error: null });
    expect(resSingle.backends?.rex).toEqual({ enabled: false, available: false, version: null, sessions: 0, error: null });

    // 5. HC_SOCKET env marks herdr-core configured: true even in auto mode with empty settings.
    mode = "auto";
    defaultLaunchBackend = "auto";
    herdrCoreSocketPath = "";
    rexBin = "";
    env = { HC_SOCKET: "/Users/alice/private-hc.sock" };
    const rEnv = makeResolver();
    const resEnv = await rEnv.resolve("auto");
    expect(resEnv.backends?.herdrCore?.configured).toBe(true);
    expect(resEnv.backends?.rex?.configured).toBe(false);
    expect(resEnv.backends?.tmux.configured).toBe(false);
  });
});

describe("mux.overview & mux.diagnostics health states, sessionHooks, nodeVersion, and privacy", () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  function setupRpcs(deps: ManagementDeps) {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      deps,
    );
    stops.push(stop);
    return {
      overview: async () => muxOverviewRpc.output.parse(await handlers.get(muxOverviewRpc.name)!({}, { paseo: noChats })) as MuxOverview,
      diagnostics: async () => diagnosticsSchema.parse(await handlers.get(muxDiagnosticsRpc.name)!({}, { paseo: noChats })) as Diagnostics,
    };
  }

  it("reports deduplicated sessionHooks across 3 backends, tolerates partial integration.list failure, and omits disabled/hookless adapters", async () => {
    const hcClient = makeClient({
      ping: async () => ({ type: "pong", version: "0.2.0", protocol: 1, capabilities: { terminals: 0 } }),
      integrations: async () => {
        throw new Error("hc integration probe failed");
      },
    });
    const rexClient = makeClient({
      ping: async () => ({ type: "pong", version: "1.0.1", protocol: 1, capabilities: { sessions: 0 } }),
      integrations: [
        makeIntegration("claude", "outdated", true),
        makeIntegration("codex", "not_installed", false),
        makeIntegration("antigravity-cli", "not_installed", true),
      ],
    });
    const tmuxClient = makeClient({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1, capabilities: { sessions: 0 } }),
      integrations: [
        makeIntegration("claude", "current", true),
        makeIntegration("codex", "not_installed", false),
        // antigravity-cli intentionally omitted from tmux; pi is disabled below.
      ],
    });

    const rpc = setupRpcs({
      readSettings: async () => ({
        piEnabled: false,
        backendMode: "auto",
        enabled: (id) => id !== "pi",
      }),
      harnesses,
      herdrCoreClient: hcClient,
      rexClient,
      tmuxClient,
      paseoUsageGuard: async () => ({ configPath: "/Users/alice/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
      companionStatus: async () => ({ state: "current" }),
      cliVersions: async () => ({ backends: { herdrCore: "0.2.0", rex: "1.0.1", tmux: "3.4" }, agents: {} }),
      homedir: () => "/Users/alice",
      env: {},
    });

    const diag = await rpc.diagnostics();
    expect(diag.nodeVersion).toBe(process.version);
    // One deduplicated entry per enabled adapter with muxIntegration !== null (generic & disabled pi omitted).
    expect(diag.sessionHooks).toEqual({
      claude: { state: "current", available: true },
      codex: { state: "not_installed", available: false },
      agy: { state: "not_installed", available: true },
    });
  });

  it("queries local integrationList even when all backends are offline, and falls back to unknown (never not_installed) if queries fail", async () => {
    const offlineHc = makeClient({
      ping: async () => {
        throw new BackendError("hc_down", "not running", { healthReason: "not_running" });
      },
      integrations: [
        makeIntegration("claude", "outdated", true),
        makeIntegration("pi", "current", true),
      ],
    });
    const offlineTmux = makeClient({
      ping: async () => {
        throw new BackendError("tmux_missing", "not installed", { healthReason: "not_installed" });
      },
      integrations: async () => {
        throw new Error("cannot read disk");
      },
    });

    const rpcWithHooks = setupRpcs({
      readSettings: async () => ({ piEnabled: true, backendMode: "auto", defaultLaunchBackend: "herdr-core" }),
      harnesses,
      herdrCoreClient: offlineHc,
      tmuxClient: offlineTmux,
      paseoUsageGuard: async () => ({ configPath: "/Users/alice/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
      companionStatus: async () => ({ state: "current" }),
      cliVersions: async () => ({ backends: { herdrCore: null, rex: null, tmux: null }, agents: {} }),
      homedir: () => "/Users/alice",
      env: {},
    });

    const diagOffline = await rpcWithHooks.diagnostics();
    expect(diagOffline.backend.connected).toBe(false);
    expect(diagOffline.backends?.herdrCore).toMatchObject({
      enabled: true,
      available: false,
      reason: "not_running",
      configured: true,
      wasAvailable: false,
    });
    expect(diagOffline.backends?.tmux).toMatchObject({
      enabled: true,
      available: false,
      reason: "not_installed",
      configured: false,
      wasAvailable: false,
    });
    expect(diagOffline.sessionHooks).toEqual({
      pi: { state: "current", available: true },
      claude: { state: "outdated", available: true },
      codex: { state: "unknown", available: true },
      agy: { state: "unknown", available: true },
    });

    // When ALL integration.list queries fail, every enabled hook adapter reports `unknown` (NEVER `not_installed`).
    const failingTmux = makeClient({
      ping: async () => {
        throw new BackendError("tmux_down", "not running", { healthReason: "not_running" });
      },
      integrations: async () => {
        throw new Error("disk unreadable");
      },
    });
    const rpcAllFail = setupRpcs({
      readSettings: async () => ({ piEnabled: true, backendMode: "tmux" }),
      harnesses,
      tmuxClient: failingTmux,
      paseoUsageGuard: async () => ({ configPath: "/Users/alice/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
      companionStatus: async () => ({ state: "current" }),
      cliVersions: async () => ({ backends: { herdrCore: null, rex: null, tmux: null }, agents: {} }),
      homedir: () => "/Users/alice",
      env: {},
    });

    const diagAllFail = await rpcAllFail.diagnostics();
    expect(diagAllFail.sessionHooks).toEqual({
      pi: { state: "unknown", available: true },
      claude: { state: "unknown", available: true },
      codex: { state: "unknown", available: true },
      agy: { state: "unknown", available: true },
    });
  });

  it("never leaks HC_SOCKET, ANTHROPIC_API_KEY, home username, or raw custom path settings in diagnostics", async () => {
    const secretSocket = "/Users/alice/super-secret-hc-socket-name.sock";
    const secretRexBin = "/Users/alice/secret-rex-dir/rex";
    const hcClient = makeClient({
      ping: async () => {
        throw new BackendError("hc_down", `socket missing at /Users/alice/.config/herdr/default.sock`, {
          healthReason: "not_running",
        });
      },
      integrations: [makeIntegration("claude", "current", true)],
    });
    const tmuxClient = makeClient({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1, capabilities: { sessions: 0 } }),
      integrations: [makeIntegration("claude", "current", true)],
    });

    const rpc = setupRpcs({
      readSettings: async () => ({
        piEnabled: true,
        backendMode: "auto",
        herdrCoreSocketPath: secretSocket,
        rexBin: secretRexBin,
      }),
      harnesses,
      herdrCoreClient: hcClient,
      tmuxClient,
      paseoUsageGuard: async () => ({ configPath: "/Users/alice/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
      companionStatus: async () => ({ state: "current", path: "/Users/alice/.pi/agent/extensions/paseo-mux-pi-input.ts" }),
      cliVersions: async () => ({ backends: { herdrCore: null, rex: null, tmux: "tmux 3.4" }, agents: {} }),
      homedir: () => "/Users/alice",
      env: {
        HC_SOCKET: "/Users/alice/env-secret-hc.sock",
        ANTHROPIC_API_KEY: "sk-ant-top-secret-key",
      },
    });

    const overview = await rpc.overview();
    expect(overview.backends?.herdrCore).toMatchObject({
      enabled: true,
      available: false,
      reason: "not_running",
      configured: true,
      wasAvailable: false,
    });

    const diag = await rpc.diagnostics();
    const serialized = JSON.stringify(diag);
    expect(diag.backends?.herdrCore?.configured).toBe(true);
    expect(diag.backends?.herdrCore?.error).toBe("socket missing at ~/.config/herdr/default.sock");
    for (const secret of [
      "alice",
      "super-secret-hc-socket-name",
      "secret-rex-dir",
      "env-secret-hc",
      "sk-ant-top-secret-key",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
