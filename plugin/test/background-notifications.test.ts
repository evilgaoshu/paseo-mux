import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginNotificationSendInput, PluginNotifications } from "@getpaseo/plugin/server";
import type { PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo, AgentStatus, PaneInfo } from "../server/backend/protocol.js";
import type { ApprovalsEnabled } from "../server/approvals.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { persistenceOf } from "../server/binding.js";
import { harnesses } from "../server/harness/registry.js";
import { createMuxNotifier } from "../server/notifications.js";
import { DEFAULT_BACKGROUND_STATE_POLL_MS, DEFAULT_STATE_POLL_LEASE_MS } from "../server/rpc-state-poll.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import type { MuxHarnessSession } from "../server/session.js";
import { OVERVIEW_SCREEN_ID } from "../shared/notifications.js";
import { muxOverviewRpc, muxOverviewSub, type MuxOverview } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";

async function flushMicrotasks(turns = 40): Promise<void> {
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
  }
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  const terminalId = overrides.terminal_id ?? "hc:t1";
  const paneId = overrides.pane_id ?? terminalId.replace(":t", ":p");
  const status = overrides.agent_status ?? "working";
  const seq = overrides.state_change_seq ?? 1;
  return {
    terminal_id: terminalId,
    pane_id: paneId,
    workspace_id: overrides.workspace_id ?? "hc:ws:1",
    tab_id: overrides.tab_id ?? "hc:tab:1:1",
    name: overrides.name ?? "worker-1",
    agent: overrides.agent === undefined ? "claude" : overrides.agent,
    title: overrides.title ?? "Background task",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "claude",
    agent_status: status,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session:
      overrides.agent_session === undefined
        ? { source: "claude", agent: "claude", kind: "id", value: `sess-${terminalId}` }
        : overrides.agent_session,
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: seq,
    completion_seq: overrides.completion_seq ?? 0,
    cwd: overrides.cwd ?? "/Users/yue/Repo/paseo-mux",
    foreground_cwd: overrides.cwd ?? "/Users/yue/Repo/paseo-mux",
    revision: seq,
    ...overrides,
  };
}

function makeFakeSession(opts: {
  terminalId: string;
  paseoAgentId: string | null;
  outcome?: "active" | "readonly";
  connected?: boolean;
  isAborted?: boolean;
  approvalsEnabled?: ApprovalsEnabled;
}): MuxHarnessSession {
  return {
    isAborted: opts.isAborted ?? false,
    paseoAgentId: opts.paseoAgentId,
    state: {
      outcome: opts.outcome ?? "active",
      connected: opts.connected ?? true,
      binding: {
        harness: "claude",
        terminalId: opts.terminalId,
        agentName: null,
        sessionRef: null,
        cwd: "/Users/yue/Repo/paseo-mux",
        submittedMessages: {},
      },
    },
    approvals: {
      enabled: opts.approvalsEnabled ?? "on",
    },
  } as unknown as MuxHarnessSession;
}

const noChats = {
  agents: {
    list: async () => ({
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    }),
  },
};

function makePersistedChatPaseo(chats: Array<{ id: string; terminalId: string; sessionId: string }>) {
  return {
    agents: {
      list: async () => ({
        entries: chats.map((chat) => ({
          agent: {
            id: chat.id,
            provider: "mux-claude",
            archivedAt: null,
            title: "Bound chat",
            cwd: "/Users/yue/Repo/paseo-mux",
            status: "idle",
            updatedAt: "2026-12-13T00:00:00Z",
            lastUserMessageAt: null,
            persistence: {
              provider: "mux-claude",
              sessionId: chat.sessionId,
              metadata: {
                pluginProviderPersistence: persistenceOf({
                  harness: "claude",
                  terminalId: chat.terminalId,
                  agentName: null,
                  sessionRef: { kind: "id", value: chat.sessionId },
                  cwd: "/Users/yue/Repo/paseo-mux",
                  submittedMessages: {},
                }),
              },
            },
          },
        })),
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      }),
    },
  };
}

interface HarnessOptions {
  initialAgents?: AgentInfo[];
  initialExtraPanes?: PaneInfo[];
  backendMode?: "auto" | "herdr-core" | "rex" | "tmux";
  initialTmuxAgents?: AgentInfo[];
  initialTmuxDown?: boolean;
  initialRexAgents?: AgentInfo[];
  initialRexDown?: boolean;
  notificationsEnabled?: boolean;
  withNotifications?: boolean;
  statePollMs?: number;
  statePollLeaseMs?: number;
  backgroundStatePollMs?: number;
  overviewSafetySnapshotMs?: number;
  healthCacheTtlMs?: number;
  openSessions?: OpenSessions;
  readSettingsOverride?: () => Promise<{ piEnabled: boolean; backendMode: "herdr-core"; notificationsEnabled?: boolean }>;
  onAgentList?: () => Promise<AgentInfo[]>;
}

function makeFakeBackendClient(opts: {
  getAgents: () => Promise<AgentInfo[]> | AgentInfo[];
  getExtraPanes?: () => PaneInfo[];
  isDown: () => boolean;
  version: string;
  onMethod?: (method: string) => void;
  onPing?: () => void;
}): PaneBackendClient {
  return {
    ping: async () => {
      opts.onPing?.();
      if (opts.isDown()) throw new Error("backend down");
      const list = await opts.getAgents();
      return { type: "pong", version: opts.version, protocol: 1, capabilities: { herdrCoreVersion: opts.version, terminals: list.length } };
    },
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    request: mockBackendRequest(async (method: string) => {
      opts.onMethod?.(method);
      if (opts.isDown()) throw new Error("backend down");
      const list = await opts.getAgents();
      if (method === "workspace.list") {
        const wsIds = [...new Set(list.map((a) => a.workspace_id))];
        return {
          type: "workspace_list",
          workspaces: wsIds.map((id, index) => ({
            workspace_id: id,
            number: index + 1,
            label: `ws-${index + 1}`,
            focused: index === 0,
            agent_status: list.find((a) => a.workspace_id === id)?.agent_status ?? "idle",
          })),
        };
      }
      if (method === "tab.list") {
        const tabMap = new Map<string, AgentInfo>();
        for (const a of list) {
          if (!tabMap.has(a.tab_id)) tabMap.set(a.tab_id, a);
        }
        return {
          type: "tab_list",
          tabs: [...tabMap.values()].map((a, index) => ({
            tab_id: a.tab_id,
            workspace_id: a.workspace_id,
            number: index + 1,
            label: `tab-${index + 1}`,
            focused: index === 0,
            agent_status: a.agent_status,
          })),
        };
      }
      if (method === "pane.list") {
        const agentPanes: PaneInfo[] = list.map((a) => ({
          pane_id: a.pane_id,
          terminal_id: a.terminal_id,
          workspace_id: a.workspace_id,
          tab_id: a.tab_id,
          focused: a.focused,
          cwd: a.cwd,
          agent: a.agent,
          title: a.title,
          agent_status: a.agent_status,
          state_labels: a.state_labels,
          tokens: a.tokens,
          agent_session: a.agent_session,
          revision: a.revision,
          ...(a.stale ? { stale: true } : {}),
        }));
        return {
          type: "pane_list",
          panes: [...agentPanes, ...(opts.getExtraPanes?.() ?? [])],
        };
      }
      if (method === "agent.list") {
        return { type: "agent_list", agents: list };
      }
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: { pane_id: "hc:p1", foreground_processes: [] } };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:p1", text: "" } };
      }
      throw new Error(`unexpected method ${method}`);
    }),
  };
}

function createTestHarness(opts: HarnessOptions = {}) {
  let clock = 1_000_000;
  let agents = opts.initialAgents ?? [makeAgent()];
  let extraPanes = opts.initialExtraPanes ?? [];
  let tmuxAgents = opts.initialTmuxAgents ?? [];
  let tmuxDown = opts.initialTmuxDown ?? false;
  let rexAgents = opts.initialRexAgents ?? [];
  let rexDown = opts.initialRexDown ?? false;
  let notificationsEnabled = opts.notificationsEnabled ?? true;
  let backendDown = false;
  const backendMode = opts.backendMode ?? "herdr-core";

  const methodCounts: Record<string, number> = {};
  let pingCalls = 0;

  const bump = (method: string) => {
    methodCounts[method] = (methodCounts[method] ?? 0) + 1;
  };

  const settingsListeners = new Set<() => void>();
  const sent: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications | undefined =
    opts.withNotifications === false
      ? undefined
      : {
          send: vi.fn(async (input) => {
            sent.push(input);
            return { status: "sent" as const, notificationId: `n-${sent.length}` };
          }),
        };

  const hcClient = makeFakeBackendClient({
    getAgents: () => (opts.onAgentList ? opts.onAgentList() : agents),
    getExtraPanes: () => extraPanes,
    isDown: () => backendDown,
    version: "0.3.0",
    onMethod: bump,
    onPing: () => {
      pingCalls += 1;
    },
  });

  const tmuxClient =
    opts.initialTmuxAgents !== undefined || opts.initialTmuxDown !== undefined
      ? makeFakeBackendClient({
          getAgents: () => tmuxAgents,
          isDown: () => tmuxDown,
          version: "3.4.0",
        })
      : undefined;

  const rexClient =
    opts.initialRexAgents !== undefined || opts.initialRexDown !== undefined
      ? makeFakeBackendClient({
          getAgents: () => rexAgents,
          isDown: () => rexDown,
          version: "0.1.0",
        })
      : undefined;

  type AnyHandler = (input: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, AnyHandler>();

  const deps: ManagementDeps = {
    readSettings:
      opts.readSettingsOverride ??
      (async () => ({
        piEnabled: true,
        backendMode,
        notificationsEnabled,
      })),
    herdrCoreClient: hcClient,
    findHerdrCore: async () => null,
    ...(tmuxClient ? { tmuxClient, findTmux: async () => "/usr/bin/tmux" } : {}),
    ...(rexClient ? { rexClient, findRex: async () => "/usr/bin/rex" } : {}),
    harnesses,
    notifications,
    openSessions: opts.openSessions,
    statePollMs: "statePollMs" in opts ? opts.statePollMs : 5_000,
    ...(opts.statePollLeaseMs !== undefined ? { statePollLeaseMs: opts.statePollLeaseMs } : {}),
    ...(opts.backgroundStatePollMs !== undefined ? { backgroundStatePollMs: opts.backgroundStatePollMs } : {}),
    ...(opts.overviewSafetySnapshotMs !== undefined ? { overviewSafetySnapshotMs: opts.overviewSafetySnapshotMs } : {}),
    ...(opts.healthCacheTtlMs !== undefined ? { healthCacheTtlMs: opts.healthCacheTtlMs } : {}),
    subscribeSettingsChange: (listener) => {
      settingsListeners.add(listener);
      return () => {
        settingsListeners.delete(listener);
      };
    },
    now: () => clock,
    companionStatus: async () => ({ state: "current", path: "/fake" }),
    paseoUsageGuard: async () => ({ configPath: "/fake/config.json", usageEnabled: false, safe: true, warning: null }),
  };

  const stop = registerManagementRpcs(
    {
      handle: ((contract: { name: string }, handler: AnyHandler) => {
        handlers.set(contract.name, handler);
      }) as never,
    },
    deps,
  );

  const advance = async (ms: number) => {
    clock += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };

  const overview = async (input: { noAutoStart?: boolean } = {}, paseo: unknown = noChats): Promise<MuxOverview> => {
    const raw = await handlers.get(muxOverviewRpc.name)!(input, { paseo });
    return muxOverviewRpc.output.parse(raw);
  };

  const subscribeOverview = (clientId = "client-1", paseo: unknown = noChats) => {
    const controller = new AbortController();
    const pushed: MuxOverview[] = [];
    const lifecycle = handlers.get(muxOverviewSub.name)!(
      { clientId },
      {
        paseo,
        signal: controller.signal,
        push: async (snapshot: MuxOverview) => {
          pushed.push(snapshot);
        },
      },
    );
    return {
      pushed,
      lifecycle,
      abort: () => controller.abort(),
    };
  };

  const triggerSettingsChange = () => {
    for (const listener of [...settingsListeners]) listener();
  };

  const resetCounts = () => {
    for (const key of Object.keys(methodCounts)) delete methodCounts[key];
    pingCalls = 0;
  };

  return {
    stop,
    sent,
    advance,
    overview,
    subscribeOverview,
    triggerSettingsChange,
    resetCounts,
    getClock: () => clock,
    setClock: (value: number) => {
      clock = value;
    },
    setAgents: (next: AgentInfo[]) => {
      agents = next;
    },
    setExtraPanes: (next: PaneInfo[]) => {
      extraPanes = next;
    },
    setTmuxAgents: (next: AgentInfo[]) => {
      tmuxAgents = next;
    },
    setTmuxDown: (down: boolean) => {
      tmuxDown = down;
    },
    setRexAgents: (next: AgentInfo[]) => {
      rexAgents = next;
    },
    setRexDown: (down: boolean) => {
      rexDown = down;
    },
    setNotificationsEnabled: (enabled: boolean) => {
      notificationsEnabled = enabled;
    },
    setBackendDown: (down: boolean) => {
      backendDown = down;
    },
    counts: (): Record<string, number> => ({ ...methodCounts, ping: pingCalls }),
  };
}

describe("Background low-frequency sampling and notification dedup", () => {
  const stops: Array<() => void> = [];

  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.useRealTimers();
  });

  it("1. samples in background with zero clients watching: suppresses startup baseline, fires working->blocked once, no repeat, fires working->idle once", async () => {
    vi.useFakeTimers();
    expect(DEFAULT_BACKGROUND_STATE_POLL_MS).toBe(30_000);

    const h = createTestHarness({
      initialAgents: [
        makeAgent({ terminal_id: "hc:t-start-blocked", agent_status: "blocked", state_change_seq: 1 }),
        makeAgent({ terminal_id: "hc:t-work", agent_status: "working", state_change_seq: 1, completion_seq: 0 }),
      ],
    });
    stops.push(h.stop);

    // Startup baseline establishes immediately without waiting 30s and fires zero notifications.
    await flushMicrotasks();
    expect(h.counts()["agent.list"]).toBe(1);
    expect(h.sent).toHaveLength(0);

    // working -> blocked fires once on next 30s background tick.
    h.setAgents([
      makeAgent({ terminal_id: "hc:t-start-blocked", agent_status: "blocked", state_change_seq: 1 }),
      makeAgent({ terminal_id: "hc:t-work", agent_status: "blocked", state_change_seq: 2, completion_seq: 0 }),
    ]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      key: "mux:blocked:hc:t-work",
      open: {
        type: "screen",
        screenId: OVERVIEW_SCREEN_ID,
        params: { filter: "blocked", focus: "hc:t-work" },
      },
    });

    // Staying blocked on subsequent ticks does NOT repeat.
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    // blocked -> working -> idle (with completion_seq bump) fires finished once.
    h.setAgents([
      makeAgent({ terminal_id: "hc:t-start-blocked", agent_status: "blocked", state_change_seq: 1 }),
      makeAgent({ terminal_id: "hc:t-work", agent_status: "working", state_change_seq: 3, completion_seq: 0 }),
    ]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    h.setAgents([
      makeAgent({ terminal_id: "hc:t-start-blocked", agent_status: "blocked", state_change_seq: 1 }),
      makeAgent({ terminal_id: "hc:t-work", agent_status: "idle", state_change_seq: 4, completion_seq: 1 }),
    ]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toMatchObject({
      key: "mux:finished:hc:t-work",
      open: {
        type: "screen",
        screenId: OVERVIEW_SCREEN_ID,
        params: { filter: "finished", focus: "hc:t-work" },
      },
    });

    // Staying idle does NOT repeat.
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(2);
  });

  it("2. honors notificationsEnabled: false at startup (zero backend calls) and live ON->OFF->ON toggles without retroactive firing", async () => {
    vi.useFakeTimers();

    // Case A: disabled at startup -> zero backend calls even over multiple intervals.
    const disabled = createTestHarness({ notificationsEnabled: false });
    stops.push(disabled.stop);
    await flushMicrotasks();
    await disabled.advance(120_000);
    expect(disabled.counts()).toEqual({ ping: 0 });
    expect(disabled.sent).toHaveLength(0);

    // Toggling OFF -> ON starts background sampling cleanly and establishes baseline without firing.
    disabled.setAgents([makeAgent({ agent_status: "blocked", state_change_seq: 2 })]);
    disabled.setNotificationsEnabled(true);
    disabled.triggerSettingsChange();
    await flushMicrotasks();
    expect(disabled.counts()["agent.list"]).toBe(1);
    expect(disabled.sent).toHaveLength(0);
    // Additional background ticks while still blocked must keep 0 notifications.
    await disabled.advance(DEFAULT_BACKGROUND_STATE_POLL_MS * 2);
    expect(disabled.sent).toHaveLength(0);

    // Case B: live ON -> OFF immediately stops sampling; OFF -> ON resumes without retroactively firing for transitions during OFF.
    const live = createTestHarness({
      initialAgents: [makeAgent({ agent_status: "working", state_change_seq: 1 })],
      notificationsEnabled: true,
    });
    stops.push(live.stop);
    await flushMicrotasks();
    expect(live.counts()["agent.list"]).toBe(1);

    // Toggle OFF -> stops timer immediately, zero subsequent backend calls.
    live.setNotificationsEnabled(false);
    live.triggerSettingsChange();
    await flushMicrotasks();
    live.resetCounts();

    // Agent becomes blocked while notifications are OFF.
    live.setAgents([makeAgent({ agent_status: "blocked", state_change_seq: 2 })]);
    await live.advance(120_000);
    expect(live.counts()).toEqual({ ping: 0 });
    expect(live.sent).toHaveLength(0);

    // Toggle back ON while agent is STILL blocked -> baseline AND baselined scopes were reset when disabled,
    // so neither the initial poll nor subsequent background ticks retroactively fire!
    live.setNotificationsEnabled(true);
    live.triggerSettingsChange();
    await flushMicrotasks();
    expect(live.counts()["agent.list"]).toBe(1);
    expect(live.sent).toHaveLength(0);
    await live.advance(DEFAULT_BACKGROUND_STATE_POLL_MS * 2);
    expect(live.sent).toHaveLength(0);

    // A NEW transition after re-enabling fires normally.
    live.setAgents([makeAgent({ agent_status: "working", state_change_seq: 3 })]);
    await live.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    live.setAgents([makeAgent({ agent_status: "blocked", state_change_seq: 4 })]);
    await live.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(live.sent).toHaveLength(1);
    expect(live.sent[0]!.key).toBe("mux:blocked:hc:t1");
  });

  it("2b. stops background timer inside sampleStates('background') if notificationsEnabled flips false without subscribeSettingsChange", async () => {
    vi.useFakeTimers();
    const h = createTestHarness({ notificationsEnabled: true });
    stops.push(h.stop);
    await flushMicrotasks();
    expect(h.counts()["agent.list"]).toBe(1);

    // Flip setting directly without triggering subscribeSettingsChange.
    h.setNotificationsEnabled(false);
    h.resetCounts();

    // Next 30s tick reads notificationsEnabled === false FIRST and returns without calling backend, stopping timer.
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.counts()).toEqual({ ping: 0 });

    // Further ticks produce zero calls too.
    await h.advance(120_000);
    expect(h.counts()).toEqual({ ping: 0 });
  });

  it("2c. ignores out-of-order readSettings() resolutions during rapid settings toggles", async () => {
    vi.useFakeTimers();
    const pendingReads: Array<(enabled: boolean) => void> = [];
    const h = createTestHarness({
      readSettingsOverride: () =>
        new Promise((resolve) => {
          pendingReads.push((enabled) => resolve({ piEnabled: true, backendMode: "herdr-core", notificationsEnabled: enabled }));
        }),
    });
    stops.push(h.stop);

    // Startup syncBackground queued read #0.
    expect(pendingReads).toHaveLength(1);

    // Rapid toggle triggers read #1 before read #0 settles.
    h.triggerSettingsChange();
    expect(pendingReads).toHaveLength(2);

    // Newer read #1 resolves FIRST with notificationsEnabled = false.
    pendingReads[1]!(false);
    await flushMicrotasks();

    // Older read #0 resolves LATE with notificationsEnabled = true -> must be ignored!
    pendingReads[0]!(true);
    await flushMicrotasks();

    await h.advance(90_000);
    expect(h.counts()).toEqual({ ping: 0 });
  });

  it("3. performs zero background polling when host lacks notifications, statePollMs is absent, or backgroundStatePollMs is 0", async () => {
    vi.useFakeTimers();

    const noNotifications = createTestHarness({ withNotifications: false });
    stops.push(noNotifications.stop);
    await flushMicrotasks();
    await noNotifications.advance(120_000);
    expect(noNotifications.counts()).toEqual({ ping: 0 });

    const noStatePoll = createTestHarness({ statePollMs: undefined });
    stops.push(noStatePoll.stop);
    await flushMicrotasks();
    await noStatePoll.advance(120_000);
    expect(noStatePoll.counts()).toEqual({ ping: 0 });

    const disabledBg = createTestHarness({ backgroundStatePollMs: 0 });
    stops.push(disabledBg.stop);
    await flushMicrotasks();
    await disabledBg.advance(120_000);
    expect(disabledBg.counts()).toEqual({ ping: 0 });
  });

  it("4. switches cleanly between 30s background and 5s foreground on unary overview and subscribe leases (never running both timers)", async () => {
    vi.useFakeTimers();
    expect(DEFAULT_STATE_POLL_LEASE_MS).toBe(60_000);

    const h = createTestHarness({
      statePollMs: 5_000,
      statePollLeaseMs: 60_000,
      backgroundStatePollMs: 30_000,
      overviewSafetySnapshotMs: 120_000,
    });
    stops.push(h.stop);
    await flushMicrotasks();
    expect(h.counts()["agent.list"]).toBe(1); // initial background baseline

    // 1. In background mode: 60s produces exactly 2 ticks (at 30s and 60s), NOT 12!
    h.resetCounts();
    await h.advance(60_000);
    expect(h.counts()["agent.list"]).toBe(2);

    // 2. Unary mux.overview switches to 5s foreground mode.
    await h.overview();
    h.resetCounts();
    // Next 55s -> exactly 11 foreground ticks (5s..55s); NO extra 30s background tick!
    await h.advance(55_000);
    expect(h.counts()["agent.list"]).toBe(11);

    // At 60s since overview: unary lease expires -> switches back to 30s background mode (no foreground tick at 60s, baselineNow: false).
    h.resetCounts();
    await h.advance(5_000);
    expect(h.counts()["agent.list"] ?? 0).toBe(0);

    // Next 60s in background mode -> exactly 2 ticks (at 30s and 60s after expiry).
    await h.advance(60_000);
    expect(h.counts()["agent.list"]).toBe(2);

    // 3. mux.overview.subscribe acquires connection-bound foreground lease -> switches to 5s.
    const sub = h.subscribeOverview("sub-1");
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(1);
    h.resetCounts();

    // Advance 30s -> exactly 6 foreground ticks (no 30s background tick!).
    await h.advance(30_000);
    expect(h.counts()["agent.list"]).toBe(6);

    // Release subscribe lease -> immediately downgrades back to 30s background mode (baselineNow: false).
    sub.abort();
    await flushMicrotasks();
    h.resetCounts();

    // First 25s -> 0 ticks (proving 5s timer is gone).
    await h.advance(25_000);
    expect(h.counts()["agent.list"] ?? 0).toBe(0);
    // At 30s -> exactly 1 background tick!
    await h.advance(5_000);
    expect(h.counts()["agent.list"]).toBe(1);
    // Next 30s -> 1 more background tick (total 2).
    await h.advance(30_000);
    expect(h.counts()["agent.list"]).toBe(2);
  });

  it("5. preserves StateStamper gap semantics across background sampling and foreground upgrade (including in-flight background sample)", async () => {
    vi.useFakeTimers();

    // Part A: background transition has stateChangedExact: false; subsequent 5s foreground transition has stateChangedExact: true.
    const h = createTestHarness({
      initialAgents: [makeAgent({ terminal_id: "hc:t1", agent_status: "working", state_change_seq: 1 })],
      statePollMs: 5_000,
      backgroundStatePollMs: 30_000,
    });
    stops.push(h.stop);
    await flushMicrotasks();

    // Transition during 30s background poll -> observed at T+30s, must remain gapped (exact: false).
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 2 })]);
    await h.advance(30_000);
    expect(h.sent).toHaveLength(1);

    // Opening overview upgrades to foreground: the background change must report stateChangedExact: false.
    await h.advance(5_000);
    const ov1 = await h.overview();
    const agent1 = ov1.workspaces[0]!.tabs[0]!.agents[0]!;
    expect(agent1.status).toBe("blocked");
    expect(agent1.stateChangedExact).toBe(false);

    // Subsequent transition during 5s foreground polling must report stateChangedExact: true!
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "idle", state_change_seq: 3, completion_seq: 1 })]);
    await h.advance(5_000);
    const ov2 = await h.overview();
    const agent2 = ov2.workspaces[0]!.tabs[0]!.agents[0]!;
    expect(agent2.status).toBe("idle");
    expect(agent2.stateChangedExact).toBe(true);
    const idleStampAt = agent2.stateChangedAt;

    // Lease expires -> switches to background -> unchanged status preserves prior exact foreground stamp,
    // while a new change during background becomes stateChangedExact: false.
    await h.advance(60_000); // lease expires at 60s
    await h.advance(30_000); // 1 background tick while still idle (seq 3)
    const ovNoAuto = await h.overview({ noAutoStart: true });
    expect(ovNoAuto.workspaces[0]!.tabs[0]!.agents[0]!.stateChangedAt).toBe(idleStampAt);
    expect(ovNoAuto.workspaces[0]!.tabs[0]!.agents[0]!.stateChangedExact).toBe(true);

    // Change during background poll -> exact becomes false.
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "working", state_change_seq: 4, completion_seq: 1 })]);
    await h.advance(30_000);
    const ovAfterBgChange = await h.overview({ noAutoStart: true });
    expect(ovAfterBgChange.workspaces[0]!.tabs[0]!.agents[0]!.status).toBe("working");
    expect(ovAfterBgChange.workspaces[0]!.tabs[0]!.agents[0]!.stateChangedExact).toBe(false);

    // Part B: in-flight background sample when ensure() runs -> ensure() waits for it and runs fresh ungapped foreground sample.
    let releaseBgList!: () => void;
    let callNum = 0;
    const inflightAgent = makeAgent({ terminal_id: "hc:t-race", agent_status: "working", state_change_seq: 1 });
    let raceAgents = [inflightAgent];
    const hRace = createTestHarness({
      initialAgents: raceAgents,
      statePollMs: 5_000,
      backgroundStatePollMs: 30_000,
      onAgentList: async () => {
        callNum += 1;
        if (callNum === 1) {
          await new Promise<void>((resolve) => {
            releaseBgList = resolve;
          });
        }
        return raceAgents;
      },
    });
    stops.push(hRace.stop);
    await flushMicrotasks();
    expect(callNum).toBe(1); // background baseline sample is in-flight!

    // Overview calls ensure() while background sample is still in-flight.
    const ovPromise = hRace.overview();
    await flushMicrotasks();
    releaseBgList();
    const ovRace1 = await ovPromise;
    expect(ovRace1.workspaces[0]!.tabs[0]!.agents[0]!.stateChangedExact).toBe(false); // first sight

    // Next 5s foreground change must be exact: true (proving in-flight background sample didn't re-gap stamper!).
    raceAgents = [makeAgent({ terminal_id: "hc:t-race", agent_status: "blocked", state_change_seq: 2 })];
    hRace.setAgents(raceAgents);
    await hRace.advance(5_000);
    const ovRace2 = await hRace.overview();
    expect(ovRace2.workspaces[0]!.tabs[0]!.agents[0]!.status).toBe("blocked");
    expect(ovRace2.workspaces[0]!.tabs[0]!.agents[0]!.stateChangedExact).toBe(true);
  });

  it("6. survives backend outage + recovery without false notifications and ignores stale: true snapshots", async () => {
    vi.useFakeTimers();
    const h = createTestHarness({
      initialAgents: [makeAgent({ terminal_id: "hc:t1", agent_status: "working", state_change_seq: 1 })],
      healthCacheTtlMs: 0,
    });
    stops.push(h.stop);
    await flushMicrotasks();

    // Transition to blocked -> fires once.
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 2 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    // Backend goes down for 3 ticks.
    h.setBackendDown(true);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS * 3);
    expect(h.sent).toHaveLength(1);

    // Backend recovers with pane STILL blocked -> zero false notifications!
    h.setBackendDown(false);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    // stale: true snapshot does not fire or corrupt baseline!
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "working", state_change_seq: 3, stale: true })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);
    // Returning to blocked (fresh) should NOT fire because baseline remained blocked (stale working was ignored).
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 4 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    // Similarly, stale blocked after fresh working must NOT fire, while subsequent fresh blocked DOES fire.
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "working", state_change_seq: 5 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 6, stale: true })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 7 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(2);
  });

  it("7. deduplicates bound running local Paseo chats by openSessions state and approval support without depending on terminalIdToAgentId", async () => {
    vi.useFakeTimers();
    const openSessions = new OpenSessions();

    // Active connected local session with approvals="on" -> suppresses BOTH blocked and finished (even with zero overview calls!).
    const activeApprovalsOn = makeFakeSession({
      terminalId: "hc:t-on",
      paseoAgentId: "pa-on",
      outcome: "active",
      connected: true,
      approvalsEnabled: "on",
    });
    // Active connected local session with approvals="off" -> fires blocked, suppresses finished.
    const activeApprovalsOff = makeFakeSession({
      terminalId: "hc:t-off",
      paseoAgentId: "pa-off",
      outcome: "active",
      connected: true,
      approvalsEnabled: "off",
    });
    // Active connected local session with approvals="unknown" -> fires blocked (conservative), suppresses finished.
    const activeApprovalsUnknown = makeFakeSession({
      terminalId: "hc:t-unk",
      paseoAgentId: "pa-unk",
      outcome: "active",
      connected: true,
      approvalsEnabled: "unknown",
    });
    // Frozen (readonly) session -> Mux notifies for BOTH blocked and finished.
    const frozenSession = makeFakeSession({
      terminalId: "hc:t-frozen",
      paseoAgentId: "pa-frozen",
      outcome: "readonly",
      connected: true,
      approvalsEnabled: "on",
    });
    // Disconnected session -> Mux notifies for BOTH blocked and finished.
    const disconnectedSession = makeFakeSession({
      terminalId: "hc:t-disc",
      paseoAgentId: "pa-disc",
      outcome: "active",
      connected: false,
      approvalsEnabled: "on",
    });

    openSessions.add(activeApprovalsOn);
    openSessions.add(activeApprovalsOff);
    openSessions.add(activeApprovalsUnknown);
    openSessions.add(frozenSession);
    openSessions.add(disconnectedSession);

    const makeAll = (status: AgentStatus, seq: number, completionSeq = 0): AgentInfo[] => [
      makeAgent({ terminal_id: "hc:t-on", agent_status: status, state_change_seq: seq, completion_seq: completionSeq }),
      makeAgent({ terminal_id: "hc:t-off", agent_status: status, state_change_seq: seq, completion_seq: completionSeq }),
      makeAgent({ terminal_id: "hc:t-unk", agent_status: status, state_change_seq: seq, completion_seq: completionSeq }),
      makeAgent({ terminal_id: "hc:t-unloaded", agent_status: status, state_change_seq: seq, completion_seq: completionSeq }),
      makeAgent({ terminal_id: "hc:t-frozen", agent_status: status, state_change_seq: seq, completion_seq: completionSeq }),
      makeAgent({ terminal_id: "hc:t-disc", agent_status: status, state_change_seq: seq, completion_seq: completionSeq }),
      makeAgent({
        terminal_id: "hc:remote/t-rem",
        pane_id: "hc:remote/p-rem",
        workspace_id: "hc:remote/ws:1",
        tab_id: "hc:remote/tab:1:1",
        agent_status: status,
        state_change_seq: seq,
        completion_seq: completionSeq,
      }),
    ];

    const h = createTestHarness({
      initialAgents: makeAll("working", 1, 0),
      openSessions,
    });
    stops.push(h.stop);

    // Note: ZERO overview calls have been made — terminalIdToAgentId is completely empty!
    await flushMicrotasks();
    expect(h.sent).toHaveLength(0);

    // 1. All panes transition working -> blocked.
    h.setAgents(makeAll("blocked", 2, 0));
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);

    const blockedKeys = h.sent.map((n) => n.key).sort();
    expect(blockedKeys).toEqual([
      "mux:blocked:hc:remote/t-rem",
      "mux:blocked:hc:t-disc",
      "mux:blocked:hc:t-frozen",
      "mux:blocked:hc:t-off",
      "mux:blocked:hc:t-unk",
      "mux:blocked:hc:t-unloaded",
    ]);
    // Active local sessions whose blocked notification fell through STILL resolve their paseoAgentId via openSessions!
    expect(h.sent.find((n) => n.key === "mux:blocked:hc:t-off")?.open).toEqual({ type: "agent", agentId: "pa-off" });
    expect(h.sent.find((n) => n.key === "mux:blocked:hc:t-unk")?.open).toEqual({ type: "agent", agentId: "pa-unk" });
    expect(h.sent.find((n) => n.key === "mux:blocked:hc:t-disc")?.open).toEqual({ type: "agent", agentId: "pa-disc" });
    // Remote pane ALWAYS opens overview screen!
    expect(h.sent.find((n) => n.key === "mux:blocked:hc:remote/t-rem")?.open).toEqual({
      type: "screen",
      screenId: OVERVIEW_SCREEN_ID,
      params: { filter: "blocked", focus: "hc:remote/t-rem" },
    });

    // Closing the suppressed `activeApprovalsOn` session while pane is STILL blocked must NOT retroactively fire!
    openSessions.delete(activeApprovalsOn);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(6);

    // Re-add `activeApprovalsOn` for finished transition checks.
    openSessions.add(activeApprovalsOn);

    // 2. All panes go back to working, then finish (idle + completion_seq = 1).
    h.sent.length = 0;
    h.setAgents(makeAll("working", 3, 0));
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    h.setAgents(makeAll("idle", 4, 1));
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);

    // ALL active connected local sessions (approvals on, off, AND unknown) suppress `finished`!
    // Unloaded, frozen, disconnected, and remote panes STILL fire `finished`.
    const finishedKeys = h.sent.map((n) => n.key).sort();
    expect(finishedKeys).toEqual([
      "mux:finished:hc:remote/t-rem",
      "mux:finished:hc:t-disc",
      "mux:finished:hc:t-frozen",
      "mux:finished:hc:t-unloaded",
    ]);

    // 3. Unloaded bound chat persisted in Paseo (known via overview, NOT in openSessions): notifies with direct agent open target!
    h.sent.length = 0;
    const paseoWithUnloaded = makePersistedChatPaseo([
      { id: "pa-unloaded", terminalId: "hc:t-unloaded", sessionId: "sess-hc:t-unloaded" },
    ]);
    await h.overview({}, paseoWithUnloaded);
    h.setAgents(makeAll("blocked", 5, 1));
    await h.advance(5_000);
    const unloadedNotif = h.sent.find((n) => n.key === "mux:blocked:hc:t-unloaded");
    expect(unloadedNotif).toBeDefined();
    expect(unloadedNotif!.open).toEqual({ type: "agent", agentId: "pa-unloaded" });
  });

  it("8. maintains strictly constant backend cost per background tick for 10, 50, and 100 panes", async () => {
    vi.useFakeTimers();

    for (const paneCount of [10, 50, 100]) {
      const manyAgents = Array.from({ length: paneCount }, (_, index) =>
        makeAgent({
          terminal_id: `hc:t-${index}`,
          pane_id: `hc:p-${index}`,
          tab_id: `hc:tab:1:${(index % 5) + 1}`,
          agent_status: index % 2 === 0 ? "working" : "idle",
          state_change_seq: 1,
        }),
      );
      const h = createTestHarness({
        initialAgents: manyAgents,
        healthCacheTtlMs: 0,
      });
      stops.push(h.stop);

      await flushMicrotasks();
      h.resetCounts();

      await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
      const counts = h.counts();
      expect(counts["agent.list"], `paneCount=${paneCount} agent.list`).toBe(1);
      expect(counts["pane.list"], `paneCount=${paneCount} pane.list`).toBe(1);
      expect(counts.ping, `paneCount=${paneCount} ping`).toBeLessThanOrEqual(1);
      expect(counts["pane.process_info"] ?? 0, `paneCount=${paneCount} pane.process_info`).toBe(0);
      expect(counts["pane.read"] ?? 0, `paneCount=${paneCount} pane.read`).toBe(0);
      expect(counts["workspace.list"] ?? 0, `paneCount=${paneCount} workspace.list`).toBe(0);
      expect(counts["tab.list"] ?? 0, `paneCount=${paneCount} tab.list`).toBe(0);

      h.stop();
    }
  });

  it("9. stops all background timers cleanly on stop() with zero subsequent backend calls", async () => {
    vi.useFakeTimers();
    const h = createTestHarness();
    await flushMicrotasks();
    expect(h.counts()["agent.list"]).toBe(1);

    h.stop();
    h.resetCounts();

    // Trigger settings change and advance timers well past multiple background intervals.
    h.triggerSettingsChange();
    await h.advance(300_000);
    expect(h.counts()).toEqual({ ping: 0 });
    expect(h.sent).toHaveLength(0);
  });

  it("10. confirms a brand-new blocked pane in an already-baselined scope (0 panes or plain-only startup) on 2nd background sample (30s/60s/90s) and cancels if it leaves blocked", async () => {
    vi.useFakeTimers();

    // Part A: backend starts with 0 panes -> scope is baselined at t=0s.
    const emptyStart = createTestHarness({ initialAgents: [] });
    stops.push(emptyStart.stop);
    await flushMicrotasks();
    expect(emptyStart.sent).toHaveLength(0);

    // Brand-new pane appears already blocked before 30s tick.
    emptyStart.setAgents([makeAgent({ terminal_id: "hc:t-new", agent_status: "blocked", state_change_seq: 1 })]);
    await emptyStart.advance(DEFAULT_BACKGROUND_STATE_POLL_MS); // 30s: 1st sight -> pending confirmation
    expect(emptyStart.sent).toHaveLength(0);

    await emptyStart.advance(DEFAULT_BACKGROUND_STATE_POLL_MS); // 60s: 2nd consecutive blocked -> fires once
    expect(emptyStart.sent).toHaveLength(1);
    expect(emptyStart.sent[0]!.key).toBe("mux:blocked:hc:t-new");

    await emptyStart.advance(DEFAULT_BACKGROUND_STATE_POLL_MS); // 90s: 3rd consecutive blocked -> no repeat
    expect(emptyStart.sent).toHaveLength(1);

    // Part B: plain-only startup + pre-existing blocked pane vs transient new blocked pane.
    const plainAndTransient = createTestHarness({
      initialAgents: [makeAgent({ terminal_id: "hc:t-pre-blocked", agent_status: "blocked", state_change_seq: 1 })],
      initialExtraPanes: [
        {
          pane_id: "hc:p-shell",
          terminal_id: "hc:t-shell",
          workspace_id: "hc:ws:1",
          tab_id: "hc:tab:1:1",
          focused: false,
          cwd: "/tmp",
          agent: null,
          title: "zsh",
          agent_status: "idle",
          state_labels: {},
          tokens: {},
          agent_session: null,
          revision: 1,
        },
      ],
    });
    stops.push(plainAndTransient.stop);
    await flushMicrotasks();
    expect(plainAndTransient.sent).toHaveLength(0);

    // Pre-existing blocked stays quiet; brand-new transient pane appears blocked at 30s -> pending confirmation.
    plainAndTransient.setAgents([
      makeAgent({ terminal_id: "hc:t-pre-blocked", agent_status: "blocked", state_change_seq: 1 }),
      makeAgent({ terminal_id: "hc:t-transient", agent_status: "blocked", state_change_seq: 1 }),
    ]);
    await plainAndTransient.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(plainAndTransient.sent).toHaveLength(0);

    // Transient pane transitions to working before 60s tick -> pending confirmation cancelled (0 notifications).
    plainAndTransient.setAgents([
      makeAgent({ terminal_id: "hc:t-pre-blocked", agent_status: "blocked", state_change_seq: 1 }),
      makeAgent({ terminal_id: "hc:t-transient", agent_status: "working", state_change_seq: 2 }),
    ]);
    await plainAndTransient.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(plainAndTransient.sent).toHaveLength(0);

    // Genuine working -> blocked at 90s fires 1 time (pre-existing blocked still 0).
    plainAndTransient.setAgents([
      makeAgent({ terminal_id: "hc:t-pre-blocked", agent_status: "blocked", state_change_seq: 1 }),
      makeAgent({ terminal_id: "hc:t-transient", agent_status: "blocked", state_change_seq: 3 }),
    ]);
    await plainAndTransient.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(plainAndTransient.sent).toHaveLength(1);
    expect(plainAndTransient.sent[0]!.key).toBe("mux:blocked:hc:t-transient");
  });

  it("11. suppresses unknown flaps in background loop (working->blocked->unknown->blocked sends 1; ->working->blocked sends 2; pending->unknown->blocked confirms once)", async () => {
    vi.useFakeTimers();
    const h = createTestHarness({
      initialAgents: [makeAgent({ terminal_id: "hc:t1", agent_status: "working", state_change_seq: 1 })],
    });
    stops.push(h.stop);
    await flushMicrotasks();
    expect(h.sent).toHaveLength(0);

    // 30s: working -> blocked (#1)
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 2 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    // 60s: blocked -> unknown
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "unknown", state_change_seq: 3 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    // 90s: unknown -> blocked (must NOT double-fire)
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 4 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(1);

    // 120s -> 150s -> 180s: blocked -> unknown -> working -> blocked (#2)
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "unknown", state_change_seq: 5 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "working", state_change_seq: 6 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    h.setAgents([makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 7 })]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(2);

    // New pane in baselined scope: blocked (pending) -> unknown -> blocked confirms once and does not repeat.
    h.setAgents([
      makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 7 }),
      makeAgent({ terminal_id: "hc:t-new-unk", agent_status: "blocked", state_change_seq: 1 }),
    ]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(2);

    h.setAgents([
      makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 7 }),
      makeAgent({ terminal_id: "hc:t-new-unk", agent_status: "unknown", state_change_seq: 2 }),
    ]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(2);

    h.setAgents([
      makeAgent({ terminal_id: "hc:t1", agent_status: "blocked", state_change_seq: 7 }),
      makeAgent({ terminal_id: "hc:t-new-unk", agent_status: "blocked", state_change_seq: 3 }),
    ]);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(3);
    expect(h.sent[2]!.key).toBe("mux:blocked:hc:t-new-unk");

    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(3);
  });

  it("12. baselines newly reachable remote hosts (hc and rex) and secondary backends (tmux) without startup noise, then confirms later brand-new blocked panes", async () => {
    vi.useFakeTimers();
    const h = createTestHarness({
      backendMode: "auto",
      healthCacheTtlMs: 0,
      initialAgents: [makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 })],
      initialTmuxAgents: [],
      initialTmuxDown: true,
      initialRexAgents: [],
      initialRexDown: false,
    });
    stops.push(h.stop);

    // Startup: local herdr-core and local rex are healthy; tmux is down; no remote hosts reachable yet.
    await flushMicrotasks();
    expect(h.sent).toHaveLength(0);

    // Tick 1 (30s): remote hc host, remote rex host, and secondary tmux backend become reachable with pre-existing blocked panes.
    const hcRemotePre = makeAgent({
      terminal_id: "hc:remote-a/t1",
      pane_id: "hc:remote-a/p1",
      workspace_id: "hc:remote-a/ws:1",
      tab_id: "hc:remote-a/tab:1:1",
      agent_status: "blocked",
      state_change_seq: 1,
    });
    const rexRemotePre = makeAgent({
      terminal_id: "rex:host-b/block:b1",
      pane_id: "rex:host-b/block:b1",
      workspace_id: "rex:host-b/ws:1",
      tab_id: "rex:host-b/tab:1:1",
      agent_status: "blocked",
      state_change_seq: 1,
    });
    const tmuxPre = makeAgent({
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      workspace_id: "tmux:$1",
      tab_id: "tmux:@1",
      agent_status: "blocked",
      state_change_seq: 1,
    });

    h.setAgents([makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 }), hcRemotePre]);
    h.setRexAgents([rexRemotePre]);
    h.setTmuxAgents([tmuxPre]);
    h.setTmuxDown(false);

    // Across 3 ticks while pre-existing panes remain blocked -> 0 notifications!
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(h.sent).toHaveLength(0);

    // Brand-new blocked panes added later in each now-baselined scope confirm on 2nd consecutive sample.
    const hcRemoteNew = makeAgent({
      terminal_id: "hc:remote-a/t2",
      pane_id: "hc:remote-a/p2",
      workspace_id: "hc:remote-a/ws:1",
      tab_id: "hc:remote-a/tab:1:1",
      agent_status: "blocked",
      state_change_seq: 1,
    });
    const rexRemoteNew = makeAgent({
      terminal_id: "rex:host-b/block:b2",
      pane_id: "rex:host-b/block:b2",
      workspace_id: "rex:host-b/ws:1",
      tab_id: "rex:host-b/tab:1:1",
      agent_status: "blocked",
      state_change_seq: 1,
    });
    const tmuxNew = makeAgent({
      terminal_id: "tmux:%2",
      pane_id: "tmux:%2",
      workspace_id: "tmux:$1",
      tab_id: "tmux:@1",
      agent_status: "blocked",
      state_change_seq: 1,
    });

    h.setAgents([makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 }), hcRemotePre, hcRemoteNew]);
    h.setRexAgents([rexRemotePre, rexRemoteNew]);
    h.setTmuxAgents([tmuxPre, tmuxNew]);

    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS); // 1st sight -> pending confirmation
    expect(h.sent).toHaveLength(0);

    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS); // 2nd consecutive blocked -> fires 1 each
    expect(h.sent.map((n) => n.key).sort()).toEqual([
      "mux:blocked:hc:remote-a/t2",
      "mux:blocked:rex:host-b/block:b2",
      "mux:blocked:tmux:%2",
    ]);

    await h.advance(DEFAULT_BACKGROUND_STATE_POLL_MS); // 3rd -> no repeat
    expect(h.sent).toHaveLength(3);
  });

  it("13. defers baselining for stale initial remote cache and suppresses runtime-new blocked panes covered by host sessions", async () => {
    vi.useFakeTimers();

    // Part A: stale: true on initial remote sample defers baselining until fresh sample arrives.
    const staleHost = createTestHarness({
      initialAgents: [
        makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 }),
        makeAgent({
          terminal_id: "hc:warm/t1",
          pane_id: "hc:warm/p1",
          workspace_id: "hc:warm/ws:1",
          tab_id: "hc:warm/tab:1:1",
          agent_status: "blocked",
          state_change_seq: 1,
          stale: true,
        }),
      ],
    });
    stops.push(staleHost.stop);
    await flushMicrotasks();
    expect(staleHost.sent).toHaveLength(0);

    // Next ticks bring fresh blocked remote panes -> treated as startup-suppressed (0 notifications across multiple ticks).
    staleHost.setAgents([
      makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 }),
      makeAgent({
        terminal_id: "hc:warm/t1",
        pane_id: "hc:warm/p1",
        workspace_id: "hc:warm/ws:1",
        tab_id: "hc:warm/tab:1:1",
        agent_status: "blocked",
        state_change_seq: 2,
      }),
    ]);
    await staleHost.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    await staleHost.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    await staleHost.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(staleHost.sent).toHaveLength(0);

    // Later brand-new blocked pane on the now-baselined warm remote host confirms on 2nd sample.
    staleHost.setAgents([
      makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 }),
      makeAgent({
        terminal_id: "hc:warm/t1",
        pane_id: "hc:warm/p1",
        workspace_id: "hc:warm/ws:1",
        tab_id: "hc:warm/tab:1:1",
        agent_status: "blocked",
        state_change_seq: 2,
      }),
      makeAgent({
        terminal_id: "hc:warm/t2",
        pane_id: "hc:warm/p2",
        workspace_id: "hc:warm/ws:1",
        tab_id: "hc:warm/tab:1:1",
        agent_status: "blocked",
        state_change_seq: 1,
      }),
    ]);
    await staleHost.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(staleHost.sent).toHaveLength(0);
    await staleHost.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(staleHost.sent).toHaveLength(1);
    expect(staleHost.sent[0]!.key).toBe("mux:blocked:hc:warm/t2");

    // Part B: runtime-new blocked pane covered by host session (isHandledByHost: true) does not retroactively fire when session closes.
    const openSessions = new OpenSessions();
    const hosted = createTestHarness({
      initialAgents: [],
      openSessions,
    });
    stops.push(hosted.stop);
    await flushMicrotasks();
    expect(hosted.sent).toHaveLength(0);

    const activeSession = makeFakeSession({
      terminalId: "hc:t-hosted",
      paseoAgentId: "pa-hosted",
      outcome: "active",
      connected: true,
      approvalsEnabled: "on",
    });
    openSessions.add(activeSession);
    hosted.setAgents([makeAgent({ terminal_id: "hc:t-hosted", agent_status: "blocked", state_change_seq: 1 })]);
    await hosted.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(hosted.sent).toHaveLength(0);

    // Session closes while pane stays blocked -> must NOT retroactively fire on subsequent ticks.
    openSessions.delete(activeSession);
    await hosted.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    await hosted.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(hosted.sent).toHaveLength(0);

    // Part C: stale plain-only initial snapshot (agents: [], panes: [{ stale: true }]) must NOT prematurely baseline scope.
    const stalePlainPane: PaneInfo = {
      pane_id: "hc:warm-plain/p0",
      terminal_id: "hc:warm-plain/t0",
      workspace_id: "hc:warm-plain/ws:1",
      tab_id: "hc:warm-plain/tab:1:1",
      focused: false,
      cwd: "/srv/warm",
      agent: null,
      title: "zsh",
      agent_status: "unknown",
      state_labels: {},
      tokens: {},
      agent_session: null,
      revision: 1,
      stale: true,
    };
    const stalePlain = createTestHarness({
      initialAgents: [makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 })],
      initialExtraPanes: [stalePlainPane],
    });
    stops.push(stalePlain.stop);
    await flushMicrotasks();
    expect(stalePlain.sent).toHaveLength(0);

    // Fresh listing arrives with pre-existing blocked agent on that remote host -> startup-suppressed (0 notifications).
    stalePlain.setExtraPanes([]);
    stalePlain.setAgents([
      makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 }),
      makeAgent({
        terminal_id: "hc:warm-plain/t1",
        pane_id: "hc:warm-plain/p1",
        workspace_id: "hc:warm-plain/ws:1",
        tab_id: "hc:warm-plain/tab:1:1",
        agent_status: "blocked",
        state_change_seq: 1,
      }),
    ]);
    await stalePlain.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    await stalePlain.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    await stalePlain.advance(DEFAULT_BACKGROUND_STATE_POLL_MS);
    expect(stalePlain.sent).toHaveLength(0);

    // Also verify overview (`mergePlainPanes`) preserves stale plain pane flag and defers baselining cleanly.
    const stalePlainOverview = createTestHarness({
      initialAgents: [makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 })],
      initialExtraPanes: [stalePlainPane],
    });
    stops.push(stalePlainOverview.stop);
    await flushMicrotasks();
    await stalePlainOverview.overview();
    expect(stalePlainOverview.sent).toHaveLength(0);
    stalePlainOverview.setExtraPanes([]);
    stalePlainOverview.setAgents([
      makeAgent({ terminal_id: "hc:t-local", agent_status: "working", state_change_seq: 1 }),
      makeAgent({
        terminal_id: "hc:warm-plain/t1",
        pane_id: "hc:warm-plain/p1",
        workspace_id: "hc:warm-plain/ws:1",
        tab_id: "hc:warm-plain/tab:1:1",
        agent_status: "blocked",
        state_change_seq: 1,
      }),
    ]);
    await stalePlainOverview.advance(5_000);
    await stalePlainOverview.advance(5_000);
    expect(stalePlainOverview.sent).toHaveLength(0);
  });

  it("OpenSessions.activeForTerminal and activeAgentIdForTerminal filter aborted, readonly, disconnected, empty, and missing-id sessions", () => {
    const open = new OpenSessions();
    const good = makeFakeSession({ terminalId: "hc:t1", paseoAgentId: "pa-1", outcome: "active", connected: true });
    const disconnected = makeFakeSession({ terminalId: "hc:t2", paseoAgentId: "pa-2", outcome: "active", connected: false });
    const readonly = makeFakeSession({ terminalId: "hc:t3", paseoAgentId: "pa-3", outcome: "readonly", connected: true });
    const aborted = makeFakeSession({ terminalId: "hc:t4", paseoAgentId: "pa-4", outcome: "active", connected: true, isAborted: true });
    const noAgentId = makeFakeSession({ terminalId: "hc:t5", paseoAgentId: null, outcome: "active", connected: true });
    const launching = makeFakeSession({ terminalId: "", paseoAgentId: "pa-6", outcome: "active", connected: true });

    for (const s of [good, disconnected, readonly, aborted, noAgentId, launching]) open.add(s);

    expect(open.activeForTerminal("hc:t1")).toEqual([good]);
    expect(open.activeAgentIdForTerminal("hc:t1")).toBe("pa-1");

    expect(open.activeForTerminal("hc:t2")).toEqual([]);
    expect(open.activeAgentIdForTerminal("hc:t2")).toBe("pa-2");

    expect(open.activeForTerminal("hc:t3")).toEqual([]);
    expect(open.activeAgentIdForTerminal("hc:t3")).toBeNull();

    expect(open.activeForTerminal("hc:t4")).toEqual([]);
    expect(open.activeAgentIdForTerminal("hc:t4")).toBeNull();

    expect(open.activeForTerminal("hc:t5")).toEqual([]);
    expect(open.activeAgentIdForTerminal("hc:t5")).toBeNull();

    expect(open.activeForTerminal("")).toEqual([]);
    expect(open.activeAgentIdForTerminal("")).toBeNull();
  });

  it("MuxNotifier.reset() clears remembered baselines so subsequent sights are treated as first sight", () => {
    const sent: PluginNotificationSendInput[] = [];
    const notifier = createMuxNotifier({
      send: (input) => {
        sent.push(input);
        return { status: "sent", notificationId: `n-${sent.length}` };
      },
    });

    const base = {
      terminalId: "hc:t1",
      paneId: "hc:p1",
      sessionRef: { kind: "id" as const, value: "s1" },
      agentKind: "claude",
      harness: "Claude Code",
      title: "Task",
      name: "w1",
      cwd: "/tmp/proj",
      paseoAgentId: null,
      plain: false,
      stateChangeSeq: 1,
      observedAt: 1_000,
      newlyFinishedUnseen: false,
      notificationsEnabled: true,
    };

    expect(notifier.observePane({ ...base, status: "working" })).toBe(false);
    notifier.reset();
    // After reset, seeing blocked is first sight -> suppressed!
    expect(notifier.observePane({ ...base, status: "blocked", stateChangeSeq: 2 })).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("sends the finished notification when a Pi session is then reported as its id", async () => {
    const id = "01a2c45a-5736-739f-9dc9-b91b79665733";
    const pi = (kind: string, value: string, over: Partial<AgentInfo>) =>
      makeAgent({ agent: "pi", agent_session: { source: "hc:pi", agent: "pi", kind, value } as AgentInfo["agent_session"], ...over });
    vi.useFakeTimers();
    const h = createTestHarness({ initialAgents: [pi("path", `/s/2026-12-30T00-29-44-631Z_${id}.jsonl`, { agent_status: "working" })] });
    await h.overview();
    h.setAgents([pi("id", id, { agent_status: "idle", state_change_seq: 2, completion_seq: 1 })]);
    await h.advance(1_000);
    await h.overview();
    await flushMicrotasks();
    expect(h.sent).toHaveLength(1);
    h.stop();
  });
});
