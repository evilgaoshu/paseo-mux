import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCompositeBackend,
  type PaneBackendClient,
} from "../server/backend/composite.js";
import { DEFAULT_HEALTH_CACHE_TTL_MS } from "../server/backend/composite-health.js";
import { DEFAULT_STATE_POLL_LEASE_MS } from "../server/rpc-state-poll.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import { diagnosticsSchema, muxOverviewRpc } from "../shared/rpc.js";
import type { BackendMode } from "../shared/settings.js";
import { mockBackendRequest } from "./fake-backend.js";

function mockBackend(handlers: {
  ping?: (options?: { signal?: AbortSignal }) => Promise<{ type: "pong"; version: string; protocol: number; capabilities?: Record<string, unknown> }>;
  request?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}): PaneBackendClient {
  const req = handlers.request ?? (async (method: string) => { throw new Error(`unhandled ${method}`); });
  return {
    request: mockBackendRequest((method: string, params: Record<string, unknown> = {}, options) =>
      method === "ping" && handlers.ping ? handlers.ping(options) : req(method, params)),
    ping: handlers.ping ?? (async () => ({ type: "pong", version: "1.0.0", protocol: 1 })),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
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

function makeEmptyBackend(prefix: "hc" | "rex" | "tmux", version: string, onPing?: () => void, onList?: (method: string) => void): PaneBackendClient {
  return mockBackend({
    ping: async () => {
      onPing?.();
      const capKey = prefix === "hc" ? "herdrCoreVersion" : prefix === "rex" ? "rexVersion" : "tmuxVersion";
      const countKey = prefix === "hc" ? "terminals" : "sessions";
      return {
        type: "pong",
        version,
        protocol: 1,
        capabilities: { [capKey]: version, [countKey]: 0 },
      };
    },
    request: async (method) => {
      onList?.(method);
      if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
      if (method === "tab.list") return { type: "tab_list", tabs: [] };
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "agent.list") return { type: "agent_list", agents: [] };
      throw new Error(`unexpected ${prefix} ${method}`);
    },
  });
}

describe("CompositeBackendClient.checkHealth TTL caching (#17-2)", () => {
  it("caches checkHealth results within the default TTL and re-probes after expiry", async () => {
    expect(DEFAULT_HEALTH_CACHE_TTL_MS).toBeGreaterThanOrEqual(5_000);
    expect(DEFAULT_HEALTH_CACHE_TTL_MS).toBeLessThanOrEqual(10_000);

    let clock = 1_000_000;
    let hcPings = 0;
    let rexPings = 0;
    let tmuxPings = 0;
    let tmuxVersion = "3.4";

    const composite = createCompositeBackend({
      mode: "auto",
      now: () => clock,
      herdrCore: mockBackend({
        ping: async () => {
          hcPings++;
          return { type: "pong", version: "0.1.23", protocol: 1, capabilities: { herdrCoreVersion: "0.1.23", terminals: 2 } };
        },
      }),
      rex: mockBackend({
        ping: async () => {
          rexPings++;
          return { type: "pong", version: "0.5.0", protocol: 1, capabilities: { rexVersion: "0.5.0", sessions: 1 } };
        },
      }),
      tmux: mockBackend({
        ping: async () => {
          tmuxPings++;
          return { type: "pong", version: tmuxVersion, protocol: 1, capabilities: { tmuxVersion, sessions: 3 } };
        },
      }),
    });

    const first = await composite.checkHealth();
    expect(first.tmux.version).toBe("3.4");
    expect([hcPings, rexPings, tmuxPings]).toEqual([1, 1, 1]);

    // Still within TTL: no backend pings executed.
    tmuxVersion = "3.5";
    clock += DEFAULT_HEALTH_CACHE_TTL_MS - 1;
    const cached = await composite.checkHealth();
    expect(cached.tmux.version).toBe("3.4");
    expect([hcPings, rexPings, tmuxPings]).toEqual([1, 1, 1]);

    // At TTL boundary: fresh probe runs and updates cached value.
    clock += 1;
    const refreshed = await composite.checkHealth();
    expect(refreshed.tmux.version).toBe("3.5");
    expect([hcPings, rexPings, tmuxPings]).toEqual([2, 2, 2]);
  });

  it("caches unavailable backend results for the TTL window and recovers once TTL expires", async () => {
    let clock = 50_000;
    let available = false;
    let tmuxPings = 0;

    const composite = createCompositeBackend({
      mode: "tmux",
      healthCacheTtlMs: 8_000,
      now: () => clock,
      tmux: mockBackend({
        ping: async () => {
          tmuxPings++;
          if (!available) throw new Error("tmux server not running");
          return { type: "pong", version: "3.4", protocol: 1, capabilities: { tmuxVersion: "3.4", sessions: 1 } };
        },
      }),
    });

    const down = await composite.checkHealth();
    expect(down.tmux).toMatchObject({ enabled: true, available: false, error: "tmux server not running" });
    expect(tmuxPings).toBe(1);

    // Backend recovers, but cached unavailable state holds until TTL expires (prevents spawn storms on down backends).
    available = true;
    clock += 7_999;
    const stillCached = await composite.checkHealth();
    expect(stillCached.tmux.available).toBe(false);
    expect(tmuxPings).toBe(1);

    // After TTL expires, probe runs and sees recovery.
    clock += 1;
    const up = await composite.checkHealth();
    expect(up.tmux).toMatchObject({ enabled: true, available: true, version: "3.4", sessions: 1, error: null });
    expect(tmuxPings).toBe(2);
  });

  it("coalesces concurrent checkHealth calls via single-flight", async () => {
    let pings = 0;
    let resolvePing!: (value: { type: "pong"; version: string; protocol: number; capabilities: Record<string, unknown> }) => void;

    const composite = createCompositeBackend({
      mode: "tmux",
      healthCacheTtlMs: 10_000,
      tmux: mockBackend({
        ping: () => {
          pings++;
          return new Promise((resolve) => { resolvePing = resolve; });
        },
      }),
    });

    const p1 = composite.checkHealth();
    const p2 = composite.checkHealth();
    const p3 = composite.checkHealth();
    expect(pings).toBe(1);

    resolvePing({ type: "pong", version: "3.4", protocol: 1, capabilities: { tmuxVersion: "3.4", sessions: 2 } });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(r1.tmux.sessions).toBe(2);
    expect(pings).toBe(1);
  });

  it("supports force: true and prevents an older slow probe from overwriting a fresher forced probe", async () => {
    const clock = 10_000;
    let callNum = 0;
    let resolveSlow!: () => void;

    const composite = createCompositeBackend({
      mode: "tmux",
      healthCacheTtlMs: 10_000,
      now: () => clock,
      tmux: mockBackend({
        ping: async () => {
          const n = ++callNum;
          if (n === 1) {
            await new Promise<void>((resolve) => { resolveSlow = resolve; });
            return { type: "pong", version: "3.3", protocol: 1, capabilities: { tmuxVersion: "3.3", sessions: 1 } };
          }
          return { type: "pong", version: "3.4", protocol: 1, capabilities: { tmuxVersion: "3.4", sessions: 2 } };
        },
      }),
    });

    const slowPromise = composite.checkHealth();
    const forcedResult = await composite.checkHealth({ force: true });
    expect(forcedResult.tmux.version).toBe("3.4");

    resolveSlow();
    const slowResult = await slowPromise;
    expect(slowResult.tmux.version).toBe("3.3");

    // Subsequent cached read must retain the newer forced result ("3.4"), not the stale "3.3".
    const after = await composite.checkHealth();
    expect(after.tmux.version).toBe("3.4");
    expect(callNum).toBe(2);
  });

  it("does not poison the cache with an aborted signal and disables caching when healthCacheTtlMs is 0", async () => {
    let pings = 0;
    const composite = createCompositeBackend({
      mode: "tmux",
      healthCacheTtlMs: 10_000,
      tmux: mockBackend({
        ping: async (opts) => {
          pings++;
          if (opts?.signal?.aborted) throw new Error("aborted");
          return { type: "pong", version: "3.4", protocol: 1, capabilities: { tmuxVersion: "3.4", sessions: 1 } };
        },
      }),
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = await composite.checkHealth({ signal: controller.signal });
    expect(aborted.tmux.available).toBe(false);
    expect(pings).toBe(1);

    // Next normal call must not receive the aborted failure from cache.
    const healthy = await composite.checkHealth();
    expect(healthy.tmux.available).toBe(true);
    expect(pings).toBe(2);

    // healthCacheTtlMs: 0 disables caching completely.
    let uncachedPings = 0;
    const uncached = createCompositeBackend({
      mode: "tmux",
      healthCacheTtlMs: 0,
      tmux: mockBackend({
        ping: async () => {
          uncachedPings++;
          return { type: "pong", version: "3.4", protocol: 1, capabilities: { tmuxVersion: "3.4", sessions: 0 } };
        },
      }),
    });
    await uncached.checkHealth();
    await uncached.checkHealth();
    expect(uncachedPings).toBe(2);
  });
});

describe("registerManagementRpcs Composite reuse & health TTL (#17-2)", () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  it("reuses Composite across overview, diagnostics, and initial state sample; only re-probes after TTL or config change", async () => {
    let clock = 100_000;
    let mode: BackendMode = "auto";
    let hcPings = 0;
    let rex1Pings = 0;
    let rex2Pings = 0;
    let tmuxPings = 0;

    const hcClient = makeEmptyBackend("hc", "0.1.23", () => { hcPings++; });
    const rex1 = makeEmptyBackend("rex", "0.5.0", () => { rex1Pings++; });
    const rex2 = makeEmptyBackend("rex", "0.6.0", () => { rex2Pings++; });
    const tmuxClient = makeEmptyBackend("tmux", "3.4", () => { tmuxPings++; });
    let activeRex = rex1;

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: mode }),
        harnesses,
        herdrCoreClient: hcClient,
        rexClient: async () => activeRex,
        tmuxClient,
        findHerdrCore: async () => null,
        findTmux: async () => null,
        paseoUsageGuard: async () => ({ configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
        statePollMs: 60_000,
        healthCacheTtlMs: 10_000,
        now: () => clock,
      } satisfies ManagementDeps,
    );
    stops.push(stop);

    // First overview triggers ensureStatePoll() -> sampleOnce() AND overview's own resolveActiveBackend().
    // Because Composite is reused and checkHealth() is cached, each backend is pinged only ONCE.
    const ov1 = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(ov1.connection.status).toBe("connected");
    expect([hcPings, rex1Pings, tmuxPings]).toEqual([1, 1, 1]);

    // Subsequent diagnostics + overview within 10s TTL hit cache (0 additional pings).
    clock += 4_000;
    const diag = diagnosticsSchema.parse(await handlers.get("mux.diagnostics")!({}, { paseo: noChats }));
    expect(diag.backends?.rex?.version).toBe("0.5.0");
    clock += 4_000;
    await handlers.get("mux.overview")!({}, { paseo: noChats });
    expect([hcPings, rex1Pings, tmuxPings]).toEqual([1, 1, 1]);

    // Advancing past 10s TTL triggers one fresh health probe on the reused Composite.
    clock += 2_000;
    await handlers.get("mux.overview")!({}, { paseo: noChats });
    expect([hcPings, rex1Pings, tmuxPings]).toEqual([2, 2, 2]);

    // Changing a backend client instance (e.g. rexBin setting changed) rebuilds Composite immediately even within TTL.
    clock += 1_000;
    activeRex = rex2;
    const ovRex2 = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(ovRex2.backends?.rex?.version).toBe("0.6.0");
    expect([hcPings, rex1Pings, rex2Pings, tmuxPings]).toEqual([3, 2, 1, 3]);

    // Changing backendMode rebuilds Composite immediately even within TTL.
    clock += 1_000;
    mode = "tmux";
    const ovTmux = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(ovTmux.backends?.mode).toBe("tmux");
    expect(ovTmux.backends?.herdrCore?.enabled).toBe(false);
    expect(ovTmux.backends?.rex?.enabled).toBe(false);
    expect(ovTmux.backends?.tmux.available).toBe(true);
    expect([hcPings, rex1Pings, rex2Pings, tmuxPings]).toEqual([3, 2, 1, 4]);
  });

  it("a user action re-probes a cached all-unavailable result instead of failing on it; polling keeps the backoff", async () => {
    const clock = 100_000;
    let up = false;
    let tmuxPings = 0;
    const tmuxClient = mockBackend({
      ping: async () => {
        tmuxPings++;
        if (!up) throw new Error("tmux is not installed");
        return { type: "pong", version: "3.4", protocol: 1, capabilities: { tmuxVersion: "3.4", sessions: 0 } };
      },
      request: async (method) => {
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
        if (method === "tab.list") return { type: "tab_list", tabs: [] };
        if (method === "agent.list") return { type: "agent_list", agents: [] };
        if (method === "pane.list") return { type: "pane_list", panes: [] };
        throw new Error(`unexpected ${method}`);
      },
    });
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    stops.push(registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "tmux" }),
        harnesses,
        tmuxClient,
        findTmux: async () => null,
        paseoUsageGuard: async () => ({ configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
        healthCacheTtlMs: 10_000,
        now: () => clock,
      } satisfies ManagementDeps,
    ));

    const ov1 = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(ov1.connection.status).toBe("unavailable");
    expect(tmuxPings).toBe(1);

    // The user starts the backend. The polled overview stays on the cached failure (no new probe)...
    up = true;
    const ov2 = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(ov2.connection.status).toBe("unavailable");
    expect(tmuxPings).toBe(1);

    // ...but an explicit action re-probes and goes through, and refreshes the cache for the overview too.
    const diag = diagnosticsSchema.parse(await handlers.get("mux.diagnostics")!({}, { paseo: noChats }));
    expect(diag.backends?.tmux.available).toBe(true);
    expect(tmuxPings).toBe(2);
    const ov3 = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(ov3.connection.status).toBe("connected");
    expect(tmuxPings).toBe(2);
  });
});

describe("Status polling lease (#17-1)", () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.useRealTimers();
  });

  function setupPolledRpc(opts: { statePollMs?: number; statePollLeaseMs?: number; healthCacheTtlMs?: number } = {}) {
    let agentListCalls = 0;
    let pingCalls = 0;
    const tmuxClient = makeEmptyBackend(
      "tmux",
      "3.4",
      () => { pingCalls++; },
      (method) => { if (method === "agent.list") agentListCalls++; },
    );
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "tmux" }),
        harnesses,
        tmuxClient,
        findTmux: async () => null,
        paseoUsageGuard: async () => ({ configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
        statePollMs: opts.statePollMs ?? 5_000,
        ...(opts.statePollLeaseMs !== undefined ? { statePollLeaseMs: opts.statePollLeaseMs } : {}),
        ...(opts.healthCacheTtlMs !== undefined ? { healthCacheTtlMs: opts.healthCacheTtlMs } : {}),
      } satisfies ManagementDeps,
    );
    stops.push(stop);
    const overview = (input: { noAutoStart?: boolean } = {}) =>
      handlers.get("mux.overview")!(input, { paseo: noChats });
    return {
      overview,
      stop,
      counts: () => ({ agentListCalls, pingCalls }),
    };
  }

  it("stops polling after 60s without overview traffic and lazily restarts on the next overview", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    expect(DEFAULT_STATE_POLL_LEASE_MS).toBe(60_000);

    const { overview, counts } = setupPolledRpc({ statePollMs: 5_000 });

    // No polling before the first overview.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(counts().agentListCalls).toBe(0);

    // First overview starts polling lazily.
    await overview();
    const afterFirst = counts().agentListCalls;
    expect(afterFirst).toBeGreaterThan(0);

    // Polls run every 5s for 55s (11 ticks: 5s, 10s, ..., 55s).
    await vi.advanceTimersByTimeAsync(55_000);
    expect(counts().agentListCalls - afterFirst).toBe(11);

    // At 60s since last overview, lease expires and clearInterval stops polling (no sample at 60s).
    const beforeExpiry = counts();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(counts().agentListCalls).toBe(beforeExpiry.agentListCalls);

    // Remaining idle for 5 more minutes produces zero polls and zero health pings.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(counts()).toEqual(beforeExpiry);

    // Next overview lazily restarts polling.
    await overview();
    const afterRestart = counts().agentListCalls;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(counts().agentListCalls - afterRestart).toBe(3);

    // Going idle again stops polling after 60s from the restart overview.
    await vi.advanceTimersByTimeAsync(45_000); // now 60s since restart (ticks at 20..55s = 8 ticks; stops at 60s)
    expect(counts().agentListCalls - afterRestart).toBe(11);
    const afterSecondExpiry = counts();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(counts()).toEqual(afterSecondExpiry);
  });

  it("extends the 60s lease on each mux.overview request", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));

    const { overview, counts } = setupPolledRpc({ statePollMs: 5_000 });

    await overview();
    const t0 = counts().agentListCalls;

    // 40s pass (8 ticks), then another overview refreshes the lease to expire at T=100s.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(counts().agentListCalls - t0).toBe(8);

    await overview();
    const t40 = counts().agentListCalls;

    // 40s later (T=80s, past 60s from T=0), polling is still active because lease was renewed at T=40s.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(counts().agentListCalls - t40).toBe(8);

    // 20s later (T=100s = 60s since T=40s): ticks at 85s, 90s, 95s (3 ticks), then expires at 100s.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(counts().agentListCalls - t40).toBe(11);

    const afterExpiry = counts();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(counts()).toEqual(afterExpiry);
  });

  it("does not start polling or extend an active lease on noAutoStart: true overview calls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));

    const { overview, counts } = setupPolledRpc({ statePollMs: 5_000 });

    // noAutoStart when idle does not start the poll loop.
    await overview({ noAutoStart: true });
    const afterNoAuto = counts().agentListCalls;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(counts().agentListCalls).toBe(afterNoAuto);

    // Normal overview starts the loop (lease expires at T=90s).
    await overview();
    await vi.advanceTimersByTimeAsync(40_000); // T=70s

    // noAutoStart at T=70s must NOT renew the lease.
    await overview({ noAutoStart: true });
    const atT70 = counts().agentListCalls;

    // 20s later (T=90s): ticks at 75s, 80s, 85s (3 ticks), then expires at T=90s.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(counts().agentListCalls - atT70).toBe(3);

    const afterExpiry = counts();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(counts()).toEqual(afterExpiry);
  });

  it("honors custom statePollLeaseMs and never restarts after stop()", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));

    const { overview, stop, counts } = setupPolledRpc({ statePollMs: 1_000, statePollLeaseMs: 5_000 });

    await overview();
    const afterStart = counts().agentListCalls;
    await vi.advanceTimersByTimeAsync(4_000); // 1s, 2s, 3s, 4s -> 4 ticks
    expect(counts().agentListCalls - afterStart).toBe(4);

    await vi.advanceTimersByTimeAsync(1_000); // 5s -> expired
    const afterExpiry = counts().agentListCalls;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(counts().agentListCalls).toBe(afterExpiry);

    // After plugin shutdown (stop()), overview must not restart polling.
    stop();
    await overview();
    const afterStoppedOverview = counts().agentListCalls;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(counts().agentListCalls).toBe(afterStoppedOverview);
  });
});
