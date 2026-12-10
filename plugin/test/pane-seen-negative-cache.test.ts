import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES,
  PANE_SEEN_NEGATIVE_CACHE_TTL_MS,
  registerManagementRpcs,
} from "../server/rpc.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { DEFAULT_VIEWER_LEASE_TTL_MS, FinishedUnseenStore } from "../server/finished-unseen.js";
import type { AgentInfo, AgentSessionRef } from "../server/backend/protocol.js";
import type { MuxHarnessSession } from "../server/session.js";
import { muxOverviewRpc, muxPaneSeenRpc } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const ref1: AgentSessionRef = { kind: "id", value: "sess-1" };

function makeAgent(terminalId: string, id = "1"): AgentInfo {
  return {
    terminal_id: terminalId,
    pane_id: `pane-${id}`,
    agent: FAKE_HARNESS_ID,
    name: `agent-${id}`,
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: ref1.value },
    workspace_id: "w1",
    tab_id: "t1",
    focused: false,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
  };
}

function makeMuxChatEntry(
  chatId: string,
  agent: AgentInfo,
  adapter: ReturnType<typeof makeFakeAdapter>,
  clock: number,
) {
  return {
    agent: {
      id: chatId,
      provider: `mux-${FAKE_HARNESS_ID}`,
      cwd: "/work",
      title: chatId,
      updatedAt: new Date(clock).toISOString(),
      lastUserMessageAt: null,
      archivedAt: null,
      persistence: {
        sessionId: ref1.value,
        metadata: {
          pluginProviderPersistence: persistenceOf(bindingOf(agent, adapter)),
        },
      },
    },
  };
}

function setupHarness(options: { now: () => number; agents?: () => AgentInfo[] }) {
  const adapter = makeFakeAdapter(new FakeTranscript());
  const openSessions = new OpenSessions();
  const finishedUnseen = new FinishedUnseenStore({
    now: options.now,
    viewerLeaseTtlMs: DEFAULT_VIEWER_LEASE_TTL_MS,
  });
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const stop = registerManagementRpcs(
    {
      handle: (rpc, fn) => {
        handlers.set(rpc.name, fn as (input: unknown, ctx: unknown) => Promise<unknown>);
      },
    },
    {
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [adapter],
      openSessions,
      finishedUnseen,
      now: options.now,
      companionStatus: async () => ({ state: "current" }),
      paseoUsageGuard: async () => ({ configPath: "/tmp/c", usageEnabled: false, safe: true, warning: null }),
      backend: {
        connect: async () => ({ version: "1.0.0" }),
        request: mockBackendRequest(async (method) => {
          const agents = options.agents?.() ?? [];
          if (method === "agent.list") return { type: "agent_list", agents };
          if (method === "workspace.list") {
            return {
              type: "workspace_list",
              workspaces: [{ workspace_id: "w1", number: 1, label: "work", focused: true, agent_status: "idle" }],
            };
          }
          if (method === "tab.list") {
            return {
              type: "tab_list",
              tabs: [{ tab_id: "t1", workspace_id: "w1", number: 1, label: "one", focused: true, agent_status: "idle" }],
            };
          }
          if (method === "pane.list") {
            return {
              type: "pane_list",
              panes: agents.map((a) => ({
                pane_id: a.pane_id,
                terminal_id: a.terminal_id,
                workspace_id: a.workspace_id,
                tab_id: a.tab_id,
                focused: false,
                cwd: a.cwd,
                agent_status: a.agent_status,
                revision: a.revision,
              })),
            };
          }
          throw new Error(`unexpected ${method}`);
        }),
      },
    },
  );
  cleanups.push(stop);

  const paneSeen = async (
    input: { terminalId?: string; agentId?: string; viewing?: boolean; viewerId?: string },
    paseo: unknown,
  ) => {
    const fn = handlers.get(muxPaneSeenRpc.name);
    if (!fn) throw new Error("mux.pane.seen handler not registered");
    return muxPaneSeenRpc.output.parse(await fn(input, { paseo }));
  };

  const overview = async (paseo: unknown) => {
    const fn = handlers.get(muxOverviewRpc.name);
    if (!fn) throw new Error("mux.overview handler not registered");
    return muxOverviewRpc.output.parse(await fn({ noAutoStart: true }, { paseo }));
  };

  return { adapter, openSessions, finishedUnseen, paneSeen, overview };
}

describe("mux.pane.seen negative cache", () => {
  it("caches missed agentIds for PANE_SEEN_NEGATIVE_CACHE_TTL_MS and retries after expiry", async () => {
    expect(PANE_SEEN_NEGATIVE_CACHE_TTL_MS).toBeGreaterThanOrEqual(60_000);
    expect(PANE_SEEN_NEGATIVE_CACHE_TTL_MS).toBeLessThanOrEqual(120_000);

    let clock = 1_000_000;
    const { paneSeen } = setupHarness({ now: () => clock });
    let listCalls = 0;
    const paseo = {
      agents: {
        list: async () => {
          listCalls += 1;
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
        },
      },
    };

    // First miss queries muxChats once.
    expect(await paneSeen({ agentId: "missing-1" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(1);

    // Repeated calls within TTL skip muxChats.
    clock += 20_000;
    expect(await paneSeen({ agentId: "missing-1" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(1);

    clock = 1_000_000 + PANE_SEEN_NEGATIVE_CACHE_TTL_MS - 1;
    expect(await paneSeen({ agentId: "missing-1" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(1);

    // Once TTL expires, muxChats is called again.
    clock = 1_000_000 + PANE_SEEN_NEGATIVE_CACHE_TTL_MS;
    expect(await paneSeen({ agentId: "missing-1" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(2);
  });

  it("still records, renews, and releases viewing leases on agent:<id> during negative cache hits", async () => {
    let clock = 2_000_000;
    const { paneSeen, finishedUnseen } = setupHarness({ now: () => clock });
    let listCalls = 0;
    const paseo = {
      agents: {
        list: async () => {
          listCalls += 1;
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
        },
      },
    };

    // Initial miss attaches viewing lease to agent:missing-viewed.
    expect(await paneSeen({ agentId: "missing-viewed", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(1);
    expect(finishedUnseen.isViewing("hc:any", "missing-viewed")).toBe(true);

    // Heartbeat renew at +20s hits negative cache (no muxChats call) AND extends the viewing lease.
    clock += 20_000;
    expect(await paneSeen({ agentId: "missing-viewed", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(1);

    // Advance +30s (50s total > 45s initial TTL, but only 30s since renew) -> lease must still be active.
    clock += 30_000;
    expect(finishedUnseen.isViewing("hc:any", "missing-viewed")).toBe(true);

    // Release viewing while still inside negative cache TTL -> no muxChats call, lease released.
    expect(await paneSeen({ agentId: "missing-viewed", viewing: false, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(1);
    expect(finishedUnseen.isViewing("hc:any", "missing-viewed")).toBe(false);
  });

  it("checks positive openSessions and agentIdToTerminalId mappings before negative cache", async () => {
    const clock = 3_000_000;
    const overviewAgent = makeAgent("hc:t-overview", "2");
    const { adapter, openSessions, finishedUnseen, paneSeen, overview } = setupHarness({
      now: () => clock,
      agents: () => [overviewAgent],
    });

    let listCalls = 0;
    let listedEntries: ReturnType<typeof makeMuxChatEntry>[] = [];
    const paseo = {
      agents: {
        list: async () => {
          listCalls += 1;
          return {
            entries: listedEntries,
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          };
        },
      },
    };

    // Seed both IDs into the negative cache.
    expect(await paneSeen({ agentId: "chat-open" }, paseo)).toEqual({ cleared: false });
    expect(await paneSeen({ agentId: "chat-overview" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(2);

    // 1. Positive mapping in openSessions bypasses negative cache immediately.
    finishedUnseen.markTurnCompleted("hc:t-open", ref1);
    const fakeSession = {
      isAborted: false,
      paseoAgentId: "chat-open",
      state: { binding: { terminalId: "hc:t-open" } },
    } as unknown as MuxHarnessSession;
    openSessions.add(fakeSession);

    expect(await paneSeen({ agentId: "chat-open", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: true,
    });
    expect(listCalls).toBe(2);
    expect(finishedUnseen.isUnseen("hc:t-open", ref1)).toBe(false);
    expect(finishedUnseen.isViewing("hc:t-open")).toBe(true);

    // 2. Positive mapping populated via mux.overview (`agentIdToTerminalId`) bypasses negative cache.
    listedEntries = [makeMuxChatEntry("chat-overview", overviewAgent, adapter, clock)];
    await overview(paseo);
    expect(listCalls).toBe(3);

    finishedUnseen.markTurnCompleted("hc:t-overview", ref1);
    expect(await paneSeen({ agentId: "chat-overview" }, paseo)).toEqual({ cleared: true });
    expect(listCalls).toBe(3);
    expect(finishedUnseen.isUnseen("hc:t-overview", ref1)).toBe(false);
  });

  it("evicts the oldest negative cache entry when PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES is exceeded", async () => {
    let clock = 4_000_000;
    const { paneSeen } = setupHarness({ now: () => clock });
    let listCalls = 0;
    const paseo = {
      agents: {
        list: async () => {
          listCalls += 1;
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
        },
      },
    };

    // Fill cache to capacity.
    for (let i = 0; i < PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES; i += 1) {
      clock += 1;
      await paneSeen({ agentId: `missing-${i}` }, paseo);
    }
    expect(listCalls).toBe(PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES);

    // Oldest entry is still cached before overflow.
    await paneSeen({ agentId: "missing-0" }, paseo);
    expect(listCalls).toBe(PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES);

    // Adding one more miss evicts `missing-0`.
    clock += 1;
    await paneSeen({ agentId: "missing-overflow" }, paseo);
    expect(listCalls).toBe(PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES + 1);

    // Newer entries remain cached.
    await paneSeen({ agentId: "missing-1" }, paseo);
    await paneSeen({ agentId: "missing-overflow" }, paseo);
    expect(listCalls).toBe(PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES + 1);

    // Evicted `missing-0` must query muxChats again.
    await paneSeen({ agentId: "missing-0" }, paseo);
    expect(listCalls).toBe(PANE_SEEN_NEGATIVE_CACHE_MAX_ENTRIES + 2);
  });

  it("coalesces concurrent misses into a single muxChats call and does not poison cache on transient errors", async () => {
    const clock = 5_000_000;
    const foundAgent = makeAgent("hc:t-found", "3");
    const retryAgent = makeAgent("hc:t-retry", "4");
    const { adapter, finishedUnseen, paneSeen } = setupHarness({ now: () => clock });

    let listCalls = 0;
    let releaseGate: () => void = () => {};
    let gate: Promise<void> | null = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let shouldFail = false;
    let entries = [makeMuxChatEntry("found-c", foundAgent, adapter, clock)];

    const paseo = {
      agents: {
        list: async () => {
          listCalls += 1;
          if (gate) {
            const currentGate = gate;
            gate = null;
            await currentGate;
          }
          if (shouldFail) {
            throw new Error("transient list failure");
          }
          return {
            entries,
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          };
        },
      },
    };

    finishedUnseen.markTurnCompleted("hc:t-found", ref1);

    // Fire 3 concurrent requests while none are cached -> only 1 muxChats call.
    const pending = Promise.all([
      paneSeen({ agentId: "missing-a", viewing: true, viewerId: "v1" }, paseo),
      paneSeen({ agentId: "missing-b", viewing: true, viewerId: "v2" }, paseo),
      paneSeen({ agentId: "found-c" }, paseo),
    ]);
    await vi.waitFor(() => expect(listCalls).toBe(1));

    releaseGate();
    const [resA, resB, resC] = await pending;
    expect(resA).toEqual({ cleared: false });
    expect(resB).toEqual({ cleared: false });
    expect(resC).toEqual({ cleared: true });
    expect(finishedUnseen.isUnseen("hc:t-found", ref1)).toBe(false);

    // Both misses are now negatively cached.
    await paneSeen({ agentId: "missing-a" }, paseo);
    await paneSeen({ agentId: "missing-b" }, paseo);
    expect(listCalls).toBe(1);

    // Transient failure must NOT poison negative cache or leak in-flight state.
    shouldFail = true;
    finishedUnseen.markTurnCompleted("hc:t-retry", ref1);
    expect(await paneSeen({ agentId: "chat-retry", viewing: true, viewerId: "v3" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(2);
    expect(finishedUnseen.isViewing("hc:any", "chat-retry")).toBe(true);

    // Once list recovers, `chat-retry` resolves immediately instead of hitting negative cache.
    shouldFail = false;
    entries = [makeMuxChatEntry("chat-retry", retryAgent, adapter, clock)];
    expect(await paneSeen({ agentId: "chat-retry" }, paseo)).toEqual({ cleared: true });
    expect(listCalls).toBe(3);
    expect(finishedUnseen.isUnseen("hc:t-retry", ref1)).toBe(false);
  });
});
