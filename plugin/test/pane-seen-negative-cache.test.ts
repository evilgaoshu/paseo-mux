import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS,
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
  it("resolves a newly created chat on the next 20s renew and attaches its terminal lease", async () => {
    expect(PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS).toBe(15_000);
    expect(PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS).toBeLessThan(20_000);
    expect(PANE_SEEN_NEGATIVE_CACHE_TTL_MS).toBe(90_000);

    let clock = 1_000_000;
    const newAgent = makeAgent("hc:t-new", "new");
    const { adapter, finishedUnseen, paneSeen } = setupHarness({ now: () => clock });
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

    // Initial lookup misses before the new mux chat appears in muxChats().
    expect(await paneSeen({ agentId: "new-chat", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(1);
    expect(finishedUnseen.isViewing("hc:t-new", "new-chat")).toBe(true);
    expect(finishedUnseen.isViewing("hc:t-new")).toBe(false);

    // Chat is now bound and listed by muxChats(); an unseen turn is waiting on the terminal.
    listedEntries = [makeMuxChatEntry("new-chat", newAgent, adapter, clock)];
    finishedUnseen.markTurnCompleted("hc:t-new", ref1);
    expect(finishedUnseen.isUnseen("hc:t-new", ref1)).toBe(true);

    // Before the initial 15s TTL expires, negative cache still skips muxChats().
    clock = 1_000_000 + PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS - 1;
    expect(await paneSeen({ agentId: "new-chat", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(1);
    expect(finishedUnseen.isViewing("hc:t-new")).toBe(false);

    // By the next 20s viewer renew, initial TTL has expired: muxChats() runs, resolves terminalId,
    // attaches the terminal lease, clears unseen state, and evicts the negative cache entry.
    clock = 1_000_000 + 20_000;
    expect(await paneSeen({ agentId: "new-chat", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: true,
    });
    expect(listCalls).toBe(2);
    expect(finishedUnseen.isUnseen("hc:t-new", ref1)).toBe(false);
    expect(finishedUnseen.isViewing("hc:t-new")).toBe(true);

    // Subsequent renew uses the cached positive mapping without calling muxChats() again.
    clock += 20_000;
    expect(await paneSeen({ agentId: "new-chat", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(2);
  });

  it("applies exponential backoff (15s -> 30s -> 60s -> 90s cap) across consecutive misses", async () => {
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

    // Miss #1 -> 15s TTL.
    const t0 = clock;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(1);

    clock = t0 + PANE_SEEN_NEGATIVE_CACHE_INITIAL_TTL_MS - 1;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(1);

    // Miss #2 arrives at +20s (after the 15s TTL expired): must retry muxChats() AND double TTL to 30s (not reset to 15s).
    const t1 = t0 + 20_000;
    clock = t1;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(2);

    clock = t1 + 15_000;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(2);

    clock = t1 + 30_000 - 1;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(2);

    // Miss #3 -> doubles TTL to 60s.
    const t2 = t1 + 30_000;
    clock = t2;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(3);

    clock = t2 + 60_000 - 1;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(3);

    // Miss #4 -> doubles and caps at PANE_SEEN_NEGATIVE_CACHE_TTL_MS (90s).
    const t3 = t2 + 60_000;
    clock = t3;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(4);

    clock = t3 + PANE_SEEN_NEGATIVE_CACHE_TTL_MS - 1;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(4);

    // Miss #5 -> stays capped at 90s.
    const t4 = t3 + PANE_SEEN_NEGATIVE_CACHE_TTL_MS;
    clock = t4;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(5);

    clock = t4 + PANE_SEEN_NEGATIVE_CACHE_TTL_MS - 1;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(5);

    clock = t4 + PANE_SEEN_NEGATIVE_CACHE_TTL_MS;
    expect(await paneSeen({ agentId: "missing-backoff" }, paseo)).toEqual({ cleared: false });
    expect(listCalls).toBe(6);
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

    // Initial miss attaches viewing lease to agent:missing-viewed (initial TTL = 15s, lease TTL = 45s).
    expect(await paneSeen({ agentId: "missing-viewed", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(1);
    expect(finishedUnseen.isViewing("hc:any", "missing-viewed")).toBe(true);

    // Renew at +10s hits initial negative cache (no muxChats call) AND extends the viewing lease to t+55s.
    clock += 10_000;
    expect(await paneSeen({ agentId: "missing-viewed", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(1);

    // Advance +40s (50s total > 45s initial lease, 40s < 45s since hit-renew) -> lease must still be active.
    clock += 40_000;
    expect(finishedUnseen.isViewing("hc:any", "missing-viewed")).toBe(true);

    // Next miss doubles negative cache TTL to 30s; releasing viewing while inside negative cache skips muxChats and releases lease.
    expect(await paneSeen({ agentId: "missing-viewed", viewing: true, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(2);

    clock += 10_000;
    expect(await paneSeen({ agentId: "missing-viewed", viewing: false, viewerId: "desktop" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(2);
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

  it("coalesces concurrent misses, skips negative caching for callers joining in-flight muxChats, and does not poison cache on transient errors", async () => {
    const clock = 5_000_000;
    const foundAgent = makeAgent("hc:t-found", "3");
    const joinedAgent = makeAgent("hc:t-joined", "4");
    const retryAgent = makeAgent("hc:t-retry", "5");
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

    // Caller A initiates muxChats (pending); callers B and C join the same in-flight request -> only 1 muxChats call.
    const reqA = paneSeen({ agentId: "missing-a", viewing: true, viewerId: "v1" }, paseo);
    await vi.waitFor(() => expect(listCalls).toBe(1));
    const reqB = paneSeen({ agentId: "missing-b", viewing: true, viewerId: "v2" }, paseo);
    const reqC = paneSeen({ agentId: "found-c" }, paseo);
    // Let B and C advance past `finishedUnseen.load()` to join the in-flight promise before releasing the gate.
    await Promise.resolve();
    expect(listCalls).toBe(1);

    releaseGate();
    const [resA, resB, resC] = await Promise.all([reqA, reqB, reqC]);
    expect(listCalls).toBe(1);
    expect(resA).toEqual({ cleared: false });
    expect(resB).toEqual({ cleared: false });
    expect(resC).toEqual({ cleared: true });
    expect(finishedUnseen.isUnseen("hc:t-found", ref1)).toBe(false);
    expect(finishedUnseen.isViewing("hc:any", "missing-a")).toBe(true);
    expect(finishedUnseen.isViewing("hc:any", "missing-b")).toBe(true);

    // Caller A initiated the request and missed -> A IS negatively cached.
    await paneSeen({ agentId: "missing-a" }, paseo);
    expect(listCalls).toBe(1);

    // Caller B joined an in-flight request that excluded B -> B is NOT negatively cached,
    // so B's next call issues a fresh muxChats lookup (and resolves if B is now listed).
    entries = [makeMuxChatEntry("missing-b", joinedAgent, adapter, clock)];
    finishedUnseen.markTurnCompleted("hc:t-joined", ref1);
    expect(await paneSeen({ agentId: "missing-b", viewing: true, viewerId: "v2" }, paseo)).toEqual({
      cleared: true,
    });
    expect(listCalls).toBe(2);
    expect(finishedUnseen.isUnseen("hc:t-joined", ref1)).toBe(false);
    expect(finishedUnseen.isViewing("hc:t-joined")).toBe(true);

    // Transient failure must NOT poison negative cache or leak in-flight state.
    shouldFail = true;
    finishedUnseen.markTurnCompleted("hc:t-retry", ref1);
    expect(await paneSeen({ agentId: "chat-retry", viewing: true, viewerId: "v3" }, paseo)).toEqual({
      cleared: false,
    });
    expect(listCalls).toBe(3);
    expect(finishedUnseen.isViewing("hc:any", "chat-retry")).toBe(true);

    // Once list recovers, `chat-retry` resolves immediately instead of hitting negative cache.
    shouldFail = false;
    entries = [makeMuxChatEntry("chat-retry", retryAgent, adapter, clock)];
    expect(await paneSeen({ agentId: "chat-retry" }, paseo)).toEqual({ cleared: true });
    expect(listCalls).toBe(4);
    expect(finishedUnseen.isUnseen("hc:t-retry", ref1)).toBe(false);
  });
});
