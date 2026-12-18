import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginNotificationSendInput, PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { createBackendRegistry, type MuxSettingsValues, type SettingsSource, type SettingsState } from "../server/backend-registry.js";
import type { PaneBackendClient } from "../server/backend/composite.js";
import { AgentInfoSchema, PaneInfoSchema, type AgentInfo, type AgentStatus, type PaneInfo } from "../server/backend/protocol.js";
import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "../server/backend/types.js";
import { persistenceOf } from "../server/binding.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { DEFAULT_VIEWER_LEASE_TTL_MS } from "../server/finished-unseen-identity.js";
import { DEFAULT_MAX_OVERVIEW_BUILD_FAILURES, DEFAULT_OVERVIEW_PUSH_COALESCE_MS, DEFAULT_OVERVIEW_SAFETY_SNAPSHOT_MS, MAX_OVERVIEW_SUBSCRIPTIONS, MAX_OVERVIEW_SUBSCRIPTIONS_PER_CLIENT } from "../server/rpc-overview-sub.js";
import { MAX_VIEWER_SUBSCRIPTIONS, MAX_VIEWER_SUBSCRIPTIONS_PER_CLIENT } from "../server/rpc-pane-seen.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import { isUnsupportedSubscriptionError } from "../client/subscription-support.js";
import {
  muxOverviewRpc,
  muxOverviewSub,
  muxPaneCloseRpc,
  muxPaneCreateRpc,
  muxPaneViewingSub,
  muxWorkspaceCreateRpc,
  type MuxOverview,
} from "../shared/rpc.js";
import { muxSettings, type BackendMode, type LaunchBackend } from "../shared/settings.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";

async function flushMicrotasks(turns = 40): Promise<void> {
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
  }
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

interface ControlledStream {
  readonly subscriptions: SubscriptionDescriptor[];
  readonly signal: AbortSignal | undefined;
  closed: boolean;
  emit(event: SubscriptionEventEnvelope): void;
  end(): void;
  fail(error: Error): void;
  stream: BackendSubscription;
}

function createControlledStream(
  subscriptions: SubscriptionDescriptor[],
  signal?: AbortSignal,
): ControlledStream {
  const queue: Array<IteratorResult<SubscriptionEventEnvelope> | { error: Error }> = [];
  let waiter: ((item: IteratorResult<SubscriptionEventEnvelope> | { error: Error }) => void) | null = null;
  let done = false;

  const pushItem = (item: IteratorResult<SubscriptionEventEnvelope> | { error: Error }) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(item);
    } else {
      queue.push(item);
    }
  };

  const ctrl: ControlledStream = {
    subscriptions,
    signal,
    closed: false,
    emit(event) {
      if (done) return;
      pushItem({ value: event, done: false });
    },
    end() {
      if (done) return;
      done = true;
      pushItem({ value: undefined as never, done: true });
    },
    fail(error) {
      if (done) return;
      done = true;
      pushItem({ error });
    },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            const item = queue.length > 0
              ? queue.shift()!
              : await new Promise<IteratorResult<SubscriptionEventEnvelope> | { error: Error }>((resolve) => {
                  if (done) {
                    resolve({ value: undefined as never, done: true });
                  } else {
                    waiter = resolve;
                  }
                });
            if ("error" in item) throw item.error;
            return item;
          },
          async return() {
            ctrl.closed = true;
            done = true;
            return { value: undefined as never, done: true };
          },
        };
      },
      close() {
        ctrl.closed = true;
        ctrl.end();
      },
    },
  };

  signal?.addEventListener("abort", () => {
    ctrl.closed = true;
    ctrl.end();
  }, { once: true });

  return ctrl;
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return AgentInfoSchema.parse({
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    workspace_id: "tmux:$1",
    tab_id: "tmux:@1",
    name: "agent-1",
    agent: FAKE_HARNESS_ID,
    title: "Working on task",
    display_agent: "Fake",
    agent_status: "idle",
    agent_session: { source: "test", agent: FAKE_HARNESS_ID, kind: "id", value: "sess-1" },
    focused: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 1,
    ...overrides,
  });
}

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return PaneInfoSchema.parse({
    pane_id: "tmux:%1",
    terminal_id: "tmux:%1",
    workspace_id: "tmux:$1",
    tab_id: "tmux:@1",
    focused: true,
    cwd: "/work",
    agent_status: "idle",
    revision: 1,
    ...overrides,
  });
}

function makeChatEntry(c: { id: string; provider: string; terminalId: string; status?: string; archivedAt?: string | null }) {
  return {
    agent: {
      id: c.id,
      provider: c.provider,
      status: c.status ?? "idle",
      archivedAt: c.archivedAt ?? null,
      cwd: "/work",
      updatedAt: "2026-12-12T10:00:00.000Z",
      persistence: {
        sessionId: "",
        metadata: {
          pluginProviderPersistence: persistenceOf({
            harness: FAKE_HARNESS_ID,
            terminalId: c.terminalId,
            agentName: "agent-1",
            sessionRef: { kind: "id", value: "sess-1" },
            cwd: "/work",
            submittedMessages: {},
            decisions: [],
          }),
        },
      },
    },
  };
}

function createHarness(opts: {
  statePollMs?: number;
  statePollLeaseMs?: number;
  overviewPushCoalesceMs?: number;
  overviewSafetySnapshotMs?: number;
  maxOverviewBuildFailures?: number;
  maxOverviewSubscriptions?: number;
  maxOverviewSubscriptionsPerClient?: number;
  maxViewerSubscriptions?: number;
  maxViewerSubscriptionsPerClient?: number;
  initialAgents?: AgentInfo[];
  initialPanes?: PaneInfo[];
  chats?: Array<{ id: string; provider: string; terminalId: string; status?: string; archivedAt?: string | null }>;
  notifications?: PluginNotificationSendInput[];
  streamMode?: "controlled" | "empty" | "error";
  finishedUnseen?: FinishedUnseenStore;
  now?: () => number;
} = {}) {
  const fakeAdapter = makeFakeAdapter();
  let agents: AgentInfo[] = opts.initialAgents ?? [makeAgent()];
  let panes: PaneInfo[] = opts.initialPanes ?? [makePane()];
  let workspaces = [{ workspace_id: "tmux:$1", number: 1, label: "proj", focused: true, agent_status: "idle" as AgentStatus }];
  let tabs = [{ tab_id: "tmux:@1", workspace_id: "tmux:$1", number: 1, label: "main", focused: true, agent_status: "idle" as AgentStatus }];

  let backendMode: BackendMode = "tmux";
  let defaultLaunchBackend: LaunchBackend = "auto";
  let enabledFlag = true;
  let readSettingsError: Error | null = null;
  let readSettingsCalls = 0;
  let workspaceListCalls = 0;
  let agentListCalls = 0;
  let subscribeCalls = 0;
  const streams: ControlledStream[] = [];
  const invalidationListeners = new Set<() => void>();
  const settingsListeners = new Set<() => void>();
  const dirtyListeners = new Set<() => void>();

  const makeClient = (): PaneBackendClient => ({
    request: mockBackendRequest(async (method, params) => {
      if (method === "workspace.list") {
        workspaceListCalls += 1;
        return { type: "workspace_list", workspaces };
      }
      if (method === "tab.list") return { type: "tab_list", tabs };
      if (method === "pane.list") return { type: "pane_list", panes };
      if (method === "agent.list") {
        agentListCalls += 1;
        return { type: "agent_list", agents };
      }
      if (method === "workspace.create") {
        const ws = { workspace_id: "tmux:$2", number: 2, label: String((params as { label?: string })?.label ?? "new"), focused: false, agent_status: "unknown" as AgentStatus };
        const tab = { tab_id: "tmux:@2", workspace_id: "tmux:$2", number: 1, label: "sh", focused: false, agent_status: "unknown" as AgentStatus };
        const pane = makePane({ pane_id: "tmux:%2", terminal_id: "tmux:%2", workspace_id: "tmux:$2", tab_id: "tmux:@2", agent_status: "unknown" });
        workspaces = [...workspaces, ws];
        tabs = [...tabs, tab];
        panes = [...panes, pane];
        return { type: "workspace_created", workspace: ws, tab, root_pane: pane };
      }
      if (method === "tab.create") {
        const tab = { tab_id: "tmux:@3", workspace_id: "tmux:$1", number: 2, label: "sh2", focused: false, agent_status: "unknown" as AgentStatus };
        const pane = makePane({ pane_id: "tmux:%3", terminal_id: "tmux:%3", workspace_id: "tmux:$1", tab_id: "tmux:@3", agent_status: "unknown" });
        tabs = [...tabs, tab];
        panes = [...panes, pane];
        return { type: "tab_created", tab, root_pane: pane };
      }
      if (method === "pane.close") {
        const targetPaneId = String((params as { pane_id?: string })?.pane_id ?? "");
        panes = panes.filter((p) => p.pane_id !== targetPaneId);
        agents = agents.filter((a) => a.pane_id !== targetPaneId);
        return { type: "pane_closed" };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: String((params as { pane_id?: string })?.pane_id ?? "tmux:%1"),
            foreground_process_group_id: 100,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      if (method === "pane.process_identity") {
        return {
          type: "pane_process_identity",
          supported: true,
          remote: false,
          host: null,
          pid: 100,
          instanceId: "100@start",
          tty: "/dev/pts/1",
        };
      }
      throw new Error(`unexpected backend method: ${method}`);
    }),
    ping: async () => ({ type: "pong", version: "3.4", protocol: 1, capabilities: { tmuxVersion: "3.4", sessions: workspaces.length } }),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    subscribe: (subscriptions, subOptions) => {
      subscribeCalls += 1;
      if (opts.streamMode === "empty") {
        const empty = createControlledStream(subscriptions, subOptions?.signal);
        empty.end();
        streams.push(empty);
        return empty.stream;
      }
      if (opts.streamMode === "error") {
        const failing = createControlledStream(subscriptions, subOptions?.signal);
        failing.fail(new Error("backend disconnected"));
        streams.push(failing);
        return failing.stream;
      }
      const ctrl = createControlledStream(subscriptions, subOptions?.signal);
      streams.push(ctrl);
      return ctrl.stream;
    },
  });

  let activeClient = makeClient();
  const finishedUnseen = opts.finishedUnseen ?? new FinishedUnseenStore(opts.now ? { now: opts.now } : {});
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server: Pick<PluginServerContext, "handle"> = {
    handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
      handlers.set(contract.name, handler);
    }) as PluginServerContext["handle"],
  };

  let chatEntries = (opts.chats ?? []).map(makeChatEntry);

  let listChatsOverride: (() => Promise<unknown>) | null = null;
  const paseo = {
    agents: {
      list: async () => {
        if (listChatsOverride) return listChatsOverride();
        return {
          entries: chatEntries,
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        };
      },
      ref: () => ({
        archive: async () => {},
        reload: async () => {},
      }),
    },
  };

  const stop = registerManagementRpcs(server, {
    readSettings: async () => {
      readSettingsCalls += 1;
      if (readSettingsError) throw readSettingsError;
      return {
        piEnabled: true,
        backendMode,
        defaultLaunchBackend,
        notificationsEnabled: true,
        enabled: () => enabledFlag,
      };
    },
    tmuxClient: async () => activeClient,
    findTmux: async () => null,
    harnesses: [fakeAdapter],
    finishedUnseen,
    ...(opts.notifications
      ? {
          notifications: {
            send: async (input: PluginNotificationSendInput) => {
              opts.notifications!.push(input);
              return { status: "sent" as const, notificationId: `n-${opts.notifications!.length}` };
            },
          },
        }
      : {}),
    paseoUsageGuard: async () => ({ configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
    companionStatus: async () => ({ state: "current" }),
    checkDirectory: async (path) => path,
    subscribeBackendInvalidation: (listener) => {
      invalidationListeners.add(listener);
      return () => { invalidationListeners.delete(listener); };
    },
    subscribeSettingsChange: (listener) => {
      settingsListeners.add(listener);
      return () => { settingsListeners.delete(listener); };
    },
    subscribeOverviewDirty: (listener) => {
      dirtyListeners.add(listener);
      return () => { dirtyListeners.delete(listener); };
    },
    ...(opts.statePollMs !== undefined ? { statePollMs: opts.statePollMs } : {}),
    ...(opts.statePollLeaseMs !== undefined ? { statePollLeaseMs: opts.statePollLeaseMs } : {}),
    ...(opts.overviewPushCoalesceMs !== undefined ? { overviewPushCoalesceMs: opts.overviewPushCoalesceMs } : {}),
    ...(opts.overviewSafetySnapshotMs !== undefined ? { overviewSafetySnapshotMs: opts.overviewSafetySnapshotMs } : {}),
    ...(opts.maxOverviewBuildFailures !== undefined ? { maxOverviewBuildFailures: opts.maxOverviewBuildFailures } : {}),
    ...(opts.maxOverviewSubscriptions !== undefined ? { maxOverviewSubscriptions: opts.maxOverviewSubscriptions } : {}),
    ...(opts.maxOverviewSubscriptionsPerClient !== undefined ? { maxOverviewSubscriptionsPerClient: opts.maxOverviewSubscriptionsPerClient } : {}),
    ...(opts.maxViewerSubscriptions !== undefined ? { maxViewerSubscriptions: opts.maxViewerSubscriptions } : {}),
    ...(opts.maxViewerSubscriptionsPerClient !== undefined ? { maxViewerSubscriptionsPerClient: opts.maxViewerSubscriptionsPerClient } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  } satisfies ManagementDeps);

  const subscribeOverview = (
    input: { clientId?: string } = {},
    subOpts: { pushImpl?: (snap: MuxOverview) => Promise<void>; preAbort?: boolean } = {},
  ) => {
    const controller = new AbortController();
    if (subOpts.preAbort) controller.abort();
    const pushed: MuxOverview[] = [];
    const push = vi.fn(async (snap: MuxOverview) => {
      const parsed = muxOverviewSub.event.parse(snap);
      if (subOpts.pushImpl) await subOpts.pushImpl(parsed);
      pushed.push(parsed);
    });
    const handler = handlers.get(muxOverviewSub.name)!;
    const ret = handler(input, {
      paseo,
      push,
      signal: controller.signal,
    } as unknown as PluginSubscriptionContext<MuxOverview>);
    let closed = false;
    let closedError: unknown = undefined;
    if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(ret).then(
        () => {
          closed = true;
        },
        (error) => {
          closed = true;
          closedError = error;
        },
      );
    }
    return {
      ret,
      pushed,
      push,
      abort: () => controller.abort(),
      controller,
      get closed() { return closed; },
      get closedError() { return closedError; },
    };
  };

  const subscribeViewing = (
    input: { terminalId?: string; agentId?: string; settled?: boolean; clientId?: string },
    subOpts: { preAbort?: boolean } = {},
  ) => {
    const controller = new AbortController();
    if (subOpts.preAbort) controller.abort();
    const pushed: Array<{ cleared: boolean }> = [];
    const push = vi.fn(async (ev: { cleared: boolean }) => {
      pushed.push(muxPaneViewingSub.event.parse(ev));
    });
    const handler = handlers.get(muxPaneViewingSub.name)!;
    const ret = handler(input, {
      paseo,
      push,
      signal: controller.signal,
    } as unknown as PluginSubscriptionContext<{ cleared: boolean }>);
    return { ret, pushed, push, abort: () => controller.abort(), controller };
  };

  return {
    stop,
    handlers,
    paseo,
    finishedUnseen,
    streams,
    subscribeOverview,
    subscribeViewing,
    get agentListCalls() { return agentListCalls; },
    get workspaceListCalls() { return workspaceListCalls; },
    get readSettingsCalls() { return readSettingsCalls; },
    get subscribeCalls() { return subscribeCalls; },
    setReadSettingsError(err: Error | null) { readSettingsError = err; },
    setAgents(next: AgentInfo[]) { agents = next; },
    setPanes(next: PaneInfo[]) { panes = next; },
    setDefaultLaunchBackend(next: LaunchBackend) { defaultLaunchBackend = next; },
    setEnabledFlag(next: boolean) { enabledFlag = next; },
    setBackendMode(next: BackendMode) { backendMode = next; },
    setListChatsOverride(fn: (() => Promise<unknown>) | null) { listChatsOverride = fn; },
    setChats(next: typeof chatEntries) { chatEntries = next; },
    replaceBackendClient() {
      activeClient = makeClient();
      for (const listener of [...invalidationListeners]) listener();
    },
    fireSettingsChange() {
      for (const listener of [...settingsListeners]) listener();
    },
    fireExternalDirty() {
      for (const listener of [...dirtyListeners]) listener();
    },
  };
}

describe("mux.overview.subscribe push subscription (#194 P2)", () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.useRealTimers();
  });

  it("returns a pending lifecycle Promise that stays open until abort, pushes initial snapshot, opens one shared 4-descriptor stream, and pushes on backend events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ statePollMs: 5_000, overviewPushCoalesceMs: 250, overviewSafetySnapshotMs: 30_000 });
    stops.push(h.stop);

    const sub = h.subscribeOverview({ clientId: "client-1" });
    // Lifecycle Promise stays pending while subscription is open (acknowledges immediately in Paseo 0.21.1,
    // resolves cleanly on abort/stop, and rejects on sustained build failures).
    expect(typeof (sub.ret as PromiseLike<unknown> | undefined)?.then).toBe("function");

    await flushMicrotasks();
    expect(sub.closed).toBe(false);
    expect(sub.pushed).toHaveLength(1);
    expect(sub.pushed[0]!.connection.status).toBe("connected");
    expect(sub.pushed[0]!.workspaces[0]!.tabs[0]!.agents[0]!.status).toBe("idle");

    // Opened ONE shared backend stream with the 4 non-empty unscoped descriptors.
    expect(h.subscribeCalls).toBe(1);
    expect(h.streams[0]!.subscriptions).toEqual([
      { type: "pane.agent_detected" },
      { type: "pane.agent_status_changed" },
      { type: "pane.updated" },
      { type: "pane.moved" },
    ]);

    // Advance past coalesce window, then emit a backend status change event.
    await vi.advanceTimersByTimeAsync(300);
    h.setAgents([makeAgent({ agent_status: "working", state_change_seq: 2 })]);
    h.streams[0]!.emit({ event: "pane.agent_status_changed", data: { pane_id: "tmux:%1" } });
    await flushMicrotasks();

    expect(sub.pushed).toHaveLength(2);
    expect(sub.pushed[1]!.workspaces[0]!.tabs[0]!.agents[0]!.status).toBe("working");

    // Aborting resolves the lifecycle Promise cleanly with no error.
    sub.abort();
    await flushMicrotasks();
    expect(sub.closed).toBe(true);
    expect(sub.closedError).toBeUndefined();
  });

  it("coalesces rapid event bursts to <= 1 push per coalesceMs with trailing-edge guarantee", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ overviewPushCoalesceMs: 250, overviewSafetySnapshotMs: 30_000 });
    stops.push(h.stop);

    const sub = h.subscribeOverview({ clientId: "client-1" });
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(1);

    // Emit 10 rapid events over 100ms right after the initial push.
    for (let i = 1; i <= 10; i++) {
      await vi.advanceTimersByTimeAsync(10);
      h.setAgents([makeAgent({ title: `Step ${i}`, state_change_seq: i + 1 })]);
      h.streams[0]!.emit({ event: "pane.updated", data: { step: i } });
    }
    // Still inside the 250ms coalesce window: zero intermediate pushes yet.
    expect(sub.pushed).toHaveLength(1);

    // At 250ms boundary: exactly ONE trailing-edge push carrying the latest state ("Step 10").
    await vi.advanceTimersByTimeAsync(150);
    expect(sub.pushed).toHaveLength(2);
    expect(sub.pushed[1]!.workspaces[0]!.tabs[0]!.agents[0]!.title).toBe("Step 10");
  });

  it("deduplicates unchanged snapshots on statePoll ticks and suppresses redundant idle wire pushes while still reconciling non-event changes (#251)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ statePollMs: 5_000, overviewPushCoalesceMs: 250, overviewSafetySnapshotMs: 30_000 });
    stops.push(h.stop);

    const sub = h.subscribeOverview({ clientId: "client-1" });
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(1);
    const initialBuilds = h.workspaceListCalls;

    // 25s pass: 5 statePoll samples run, serverNow advances, state unchanged -> ZERO extra builds, ZERO wire pushes.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(h.workspaceListCalls).toBe(initialBuilds);
    expect(sub.pushed).toHaveLength(1);

    // At 30s reconciliation boundary: server rebuilds once to check non-event facts, but since semantic state is
    // unchanged, ZERO redundant wire pushes are sent (and safetyTimer does NOT spin).
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.workspaceListCalls).toBe(initialBuilds + 1);
    expect(sub.pushed).toHaveLength(1);

    // Another 30s idle (t=60s) -> exactly 1 more reconciliation build, STILL ZERO redundant wire pushes!
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.workspaceListCalls).toBe(initialBuilds + 2);
    expect(sub.pushed).toHaveLength(1);

    // Non-event fact changes silently (e.g. defaultLaunchBackend without firing settings event): next 30s check catches & pushes it!
    h.setDefaultLaunchBackend("tmux");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sub.pushed).toHaveLength(2);
    expect(sub.pushed[1]!.defaultLaunchBackend).toBe("tmux");
  });

  it("closes active subscriptions with a transient error after consecutive build failures reach threshold (#251)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    expect(DEFAULT_MAX_OVERVIEW_BUILD_FAILURES).toBe(4);
    const h = createHarness({
      statePollMs: 5_000,
      overviewPushCoalesceMs: 250,
      overviewSafetySnapshotMs: 30_000,
      maxOverviewBuildFailures: 4,
      streamMode: "controlled",
    });
    stops.push(h.stop);

    h.setReadSettingsError(new Error("settings unreadable"));
    const sub = h.subscribeOverview({ clientId: "client-fail" });
    await flushMicrotasks();
    expect(sub.closed).toBe(false);
    expect(sub.pushed).toHaveLength(0);

    // Attempt 2 (250ms backoff) fails; an external dirty event arrives and MUST NOT reset the consecutive failure streak!
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    expect(sub.closed).toBe(false);

    h.fireExternalDirty();
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    expect(sub.closed).toBe(false);

    // Attempt 4 fails -> hits threshold (4) -> closes subscription with transient error and tears down poll/stream resources!
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(sub.closed).toBe(true);
    expect(sub.closedError).toBeInstanceOf(Error);
    expect((sub.closedError as Error).message).toMatch(/failed after 4 consecutive attempts.*settings unreadable/i);
    // Error MUST be classified as transient (retryable), never permanently unsupported.
    expect(isUnsupportedSubscriptionError(sub.closedError)).toBe(false);
    expect(h.subscribeCalls).toBe(0);

    // State poll lease & stream retry timer were released (no leaked ticks or stream opens after teardown).
    const agentCallsAfterClose = h.agentListCalls;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.agentListCalls).toBe(agentCallsAfterClose);
    expect(h.subscribeCalls).toBe(0);

    // Once settings recover, a subsequent client reconnect gets a fresh budget and succeeds immediately.
    h.setReadSettingsError(null);
    const recovered = h.subscribeOverview({ clientId: "client-fail" });
    await flushMicrotasks();
    expect(recovered.closed).toBe(false);
    expect(recovered.pushed).toHaveLength(1);
    expect(h.streams[0]!.closed).toBe(false);

    // Sustained mid-stream build failures ALSO close the live subscription and tear down the open backend stream!
    h.setReadSettingsError(new Error("settings corrupted mid-stream"));
    h.fireExternalDirty();
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(recovered.closed).toBe(true);
    expect(recovered.closedError).toBeInstanceOf(Error);
    expect((recovered.closedError as Error).message).toMatch(/failed after 4 consecutive attempts.*settings corrupted mid-stream/i);
    expect(h.streams[0]!.closed).toBe(true);
  });

  it("does not spin-loop microtasks when initial build fails (e.g. invalid settings) and recovers on retry or settings fix", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({
      overviewPushCoalesceMs: 250,
      overviewSafetySnapshotMs: 30_000,
      streamMode: "empty",
    });
    stops.push(h.stop);

    h.setReadSettingsError(new Error("settings invalid"));
    const sub = h.subscribeOverview({ clientId: "client-invalid" });
    await flushMicrotasks();

    // Must have attempted only the initial build (plus backend stream read), NOT spun in a microtask loop!
    const callsAfterFailure = h.readSettingsCalls;
    expect(callsAfterFailure).toBeLessThanOrEqual(4);
    expect(sub.pushed).toHaveLength(0);

    // Fix settings -> retry timer fires cleanly after backoff and pushes initial snapshot!
    h.setReadSettingsError(null);
    await vi.advanceTimersByTimeAsync(300);
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(1);
  });

  it("skips idle overview rebuilds on unchanged statePoll ticks, while catching external plain-pane adds and kills", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({
      statePollMs: 5_000,
      overviewPushCoalesceMs: 250,
      overviewSafetySnapshotMs: 120_000,
    });
    stops.push(h.stop);

    const sub = h.subscribeOverview({ clientId: "client-idle" });
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(1);
    const initialWorkspaceBuilds = h.workspaceListCalls;

    // 4 idle 5s statePoll ticks (20s): ZERO extra buildOverviewSnapshot runs!
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.workspaceListCalls).toBe(initialWorkspaceBuilds);
    expect(sub.pushed).toHaveLength(1);

    // External plain pane added outside Mux (no backend event emitted): next 5s statePoll tick detects pane.list delta!
    h.setPanes([
      makePane(),
      makePane({ pane_id: "tmux:%99", terminal_id: "tmux:%99", agent_status: "unknown" }),
    ]);
    await vi.advanceTimersByTimeAsync(5_300);
    await flushMicrotasks();
    expect(h.workspaceListCalls).toBe(initialWorkspaceBuilds + 1);
    expect(sub.pushed).toHaveLength(2);
    expect(sub.pushed[1]!.workspaces[0]!.tabs[0]!.agents.map((a) => a.terminalId)).toContain("tmux:%99");

    // External plain pane killed: next 5s tick detects removal and pushes!
    h.setPanes([makePane()]);
    await vi.advanceTimersByTimeAsync(5_300);
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(3);
    expect(sub.pushed[2]!.workspaces[0]!.tabs[0]!.agents.map((a) => a.terminalId)).not.toContain("tmux:%99");
  });

  it("holds statePoll lease indefinitely while subscribed and releases it immediately on last subscriber abort", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ statePollMs: 5_000, statePollLeaseMs: 60_000, overviewPushCoalesceMs: 250, overviewSafetySnapshotMs: 120_000 });
    stops.push(h.stop);

    const sub = h.subscribeOverview({ clientId: "client-1" });
    await flushMicrotasks();

    // Advance 90s (well past 60s unary statePollLeaseMs): polling stays alive!
    await vi.advanceTimersByTimeAsync(90_000);
    const callsAt90s = h.agentListCalls;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.agentListCalls).toBeGreaterThan(callsAt90s);

    // Last subscriber disconnects -> immediately releases statePoll lease and aborts backend stream!
    sub.abort();
    expect(h.streams[0]!.closed).toBe(true);
    const callsAfterAbort = h.agentListCalls;

    // Advancing 120s produces ZERO statePoll ticks and ZERO pushes.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.agentListCalls).toBe(callsAfterAbort);
  });

  it("lets an unexpired unary mux.overview lease finish naturally when subscription releases early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ statePollMs: 5_000, statePollLeaseMs: 60_000, overviewPushCoalesceMs: 250, overviewSafetySnapshotMs: 120_000 });
    stops.push(h.stop);

    // Unary overview establishes a 60s poll lease at T=0.
    await h.handlers.get(muxOverviewRpc.name)!({}, { paseo: h.paseo });
    const sub = h.subscribeOverview({ clientId: "client-1" });
    await flushMicrotasks();

    // Subscription releases at T=20s (40s left on unary lease): polling continues until T=60s.
    await vi.advanceTimersByTimeAsync(20_000);
    sub.abort();
    const atT20 = h.agentListCalls;
    await vi.advanceTimersByTimeAsync(35_000); // T=55s: 7 ticks
    expect(h.agentListCalls - atT20).toBe(7);

    // At T=60s: unary lease expires and polling stops.
    const atT55 = h.agentListCalls;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.agentListCalls).toBe(atT55);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.agentListCalls).toBe(atT55);
  });

  it("sends an immediate full snapshot to a second subscriber or reconnect without duplicating to synced subscribers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ overviewPushCoalesceMs: 250, overviewSafetySnapshotMs: 30_000 });
    stops.push(h.stop);

    const sub1 = h.subscribeOverview({ clientId: "client-1" });
    await flushMicrotasks();
    expect(sub1.pushed).toHaveLength(1);

    // Second subscriber joins 50ms later (inside coalesce window): gets full snapshot immediately,
    // shares the single backend stream, and sub1 does NOT get a redundant push.
    await vi.advanceTimersByTimeAsync(50);
    const sub2 = h.subscribeOverview({ clientId: "client-2" });
    await flushMicrotasks();
    expect(sub2.pushed).toHaveLength(1);
    expect(sub1.pushed).toHaveLength(1);
    expect(h.subscribeCalls).toBe(1);

    // Disconnect and reconnect sub2 -> receives a fresh full snapshot promptly.
    sub2.abort();
    const sub2Reconnected = h.subscribeOverview({ clientId: "client-2" });
    await flushMicrotasks();
    expect(sub2Reconnected.pushed).toHaveLength(1);
    expect(sub1.pushed).toHaveLength(1);
  });

  it("enforces global and per-client subscription caps synchronously without leaking leases", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    expect(MAX_OVERVIEW_SUBSCRIPTIONS).toBe(32);
    expect(MAX_OVERVIEW_SUBSCRIPTIONS_PER_CLIENT).toBe(4);
    expect(DEFAULT_OVERVIEW_PUSH_COALESCE_MS).toBe(250);
    expect(DEFAULT_OVERVIEW_SAFETY_SNAPSHOT_MS).toBe(30_000);

    const h = createHarness({
      statePollMs: 5_000,
      maxOverviewSubscriptions: 3,
      maxOverviewSubscriptionsPerClient: 2,
    });
    stops.push(h.stop);

    const s1 = h.subscribeOverview({ clientId: "c-a" });
    const s2 = h.subscribeOverview({ clientId: "c-a" });
    // 3rd from same client rejected synchronously.
    expect(() => h.subscribeOverview({ clientId: "c-a" })).toThrow(/limit 2/i);

    // Another client can still take slot 3 (global cap = 3).
    const s3 = h.subscribeOverview({ clientId: "c-b" });
    // 4th globally rejected synchronously.
    expect(() => h.subscribeOverview({ clientId: "c-c" })).toThrow(/limit 3/i);

    // Releasing one frees both global and per-client slots.
    s1.abort();
    const s4 = h.subscribeOverview({ clientId: "c-a" });
    await flushMicrotasks();
    expect(s4.pushed).toHaveLength(1);

    // Releasing all remaining subscriptions stops polling immediately (no leaked leases).
    s2.abort();
    s3.abort();
    s4.abort();
    const afterAllAborted = h.agentListCalls;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.agentListCalls).toBe(afterAllAborted);
  });

  it("uses a latest-wins push pump and swallows push rejections cleanly", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ overviewPushCoalesceMs: 10, overviewSafetySnapshotMs: 30_000 });
    stops.push(h.stop);

    let releaseFirstPush!: () => void;
    let callCount = 0;
    const sub = h.subscribeOverview(
      { clientId: "slow-client" },
      {
        pushImpl: async () => {
          callCount += 1;
          if (callCount === 1) {
            await new Promise<void>((resolve) => { releaseFirstPush = resolve; });
          }
        },
      },
    );
    await flushMicrotasks();
    expect(callCount).toBe(1);

    // While push #1 is in flight, push #2 and #3 arrive -> latest-wins drops #2 and sends #3.
    await vi.advanceTimersByTimeAsync(20);
    h.setAgents([makeAgent({ title: "Intermediate", state_change_seq: 2 })]);
    h.streams[0]!.emit({ event: "pane.updated", data: {} });
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(20);
    h.setAgents([makeAgent({ title: "Final", state_change_seq: 3 })]);
    h.streams[0]!.emit({ event: "pane.updated", data: {} });
    await flushMicrotasks();

    releaseFirstPush();
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(2);
    expect(sub.pushed[1]!.workspaces[0]!.tabs[0]!.agents[0]!.title).toBe("Final");

    // Rejecting push never causes an unhandled rejection.
    const failingSub = h.subscribeOverview(
      { clientId: "failing-client" },
      { pushImpl: async () => { throw new Error("socket closed"); } },
    );
    await flushMicrotasks();
    expect(failingSub.push).toHaveBeenCalledTimes(1);
    failingSub.abort();
  });

  it("pushes on settings change, backend invalidation (rebinding stream), mutation RPCs, and external dirty hooks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ overviewPushCoalesceMs: 50, overviewSafetySnapshotMs: 60_000 });
    stops.push(h.stop);

    const sub = h.subscribeOverview({ clientId: "client-1" });
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(1);

    // 1. Settings change (defaultLaunchBackend) triggers push.
    await vi.advanceTimersByTimeAsync(100);
    h.setDefaultLaunchBackend("tmux");
    h.fireSettingsChange();
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(2);
    expect(sub.pushed[1]!.defaultLaunchBackend).toBe("tmux");

    // 2. Backend invalidation rebinds the shared backend stream and pushes.
    await vi.advanceTimersByTimeAsync(100);
    const oldStream = h.streams[0]!;
    h.setAgents([makeAgent({ title: "After invalidation", state_change_seq: 2 })]);
    h.replaceBackendClient();
    await flushMicrotasks();
    expect(oldStream.closed).toBe(true);
    expect(h.subscribeCalls).toBe(2);
    expect(sub.pushed).toHaveLength(3);
    expect(sub.pushed[2]!.workspaces[0]!.tabs[0]!.agents[0]!.title).toBe("After invalidation");

    // 3. Mutation RPCs (`mux.workspace.create`, `mux.pane.create`, `mux.pane.close`) trigger push.
    await vi.advanceTimersByTimeAsync(100);
    await h.handlers.get(muxWorkspaceCreateRpc.name)!({ cwd: "/new", label: "new-ws" }, { paseo: h.paseo });
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(4);
    expect(sub.pushed[3]!.workspaces).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(100);
    await h.handlers.get(muxPaneCreateRpc.name)!({ workspaceId: "tmux:$1" }, { paseo: h.paseo });
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(5);

    await vi.advanceTimersByTimeAsync(100);
    await h.handlers.get(muxPaneCloseRpc.name)!({ terminalId: "tmux:%3", paneId: "tmux:%3" }, { paseo: h.paseo });
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(6);

    // 4. External dirty hook (e.g. Paseo `agent.create.after` / `agent.archive.after` / `agent.permission.before`).
    await vi.advanceTimersByTimeAsync(100);
    h.setAgents([makeAgent({ title: "Hook updated", state_change_seq: 3 })]);
    h.fireExternalDirty();
    await flushMicrotasks();
    expect(sub.pushed).toHaveLength(7);
    expect(sub.pushed[6]!.workspaces[0]!.tabs[0]!.agents[0]!.title).toBe("Hook updated");
  });

  it("backs off backend stream retries without spin-looping and stops retrying on unsubscribe", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ streamMode: "error", overviewSafetySnapshotMs: 120_000 });
    stops.push(h.stop);

    const sub = h.subscribeOverview({ clientId: "client-1" });
    await flushMicrotasks();
    expect(h.subscribeCalls).toBe(1);

    // Exponential backoff: 1s, 2s, 4s -> 3 retries over 7s (not a spin loop).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.subscribeCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.subscribeCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(h.subscribeCalls).toBe(4);

    // Unsubscribing cancels pending retry timer cleanly.
    sub.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.subscribeCalls).toBe(4);
  });

  it("ignores pre-aborted signals and cleans up everything on plugin stop()", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const h = createHarness({ statePollMs: 5_000 });
    stops.push(h.stop);

    const preAborted = h.subscribeOverview({ clientId: "pre" }, { preAbort: true });
    await flushMicrotasks();
    expect(preAborted.pushed).toHaveLength(0);
    expect(h.subscribeCalls).toBe(0);

    const live = h.subscribeOverview({ clientId: "live" });
    await flushMicrotasks();
    expect(live.pushed).toHaveLength(1);

    h.stop();
    expect(h.streams[0]!.closed).toBe(true);
    const callsAfterStop = h.agentListCalls;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.agentListCalls).toBe(callsAfterStop);
    expect(live.pushed).toHaveLength(1);
  });
});

describe("mux.pane.viewing connection-bound viewer lease subscription (#194 P2)", () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.useRealTimers();
  });

  it("returns void synchronously, acquires lease immediately, suppresses unseen & notifications past TTL, clears unseen dot, and pushes overview update", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
    const notifications: PluginNotificationSendInput[] = [];
    const h = createHarness({
      statePollMs: 5_000,
      overviewPushCoalesceMs: 50,
      overviewSafetySnapshotMs: 120_000,
      notifications,
      initialAgents: [makeAgent({ agent_status: "working", state_change_seq: 1 })],
    });
    stops.push(h.stop);

    // Subscribe to overview to verify unseen dot appears and then clears via push.
    const overviewSub = h.subscribeOverview({ clientId: "ov-1" });
    await flushMicrotasks();
    expect(overviewSub.pushed).toHaveLength(1);

    // Agent finishes while NOT viewed -> unseen dot appears + notification fires.
    await vi.advanceTimersByTimeAsync(100);
    h.setAgents([makeAgent({ agent_status: "idle", state_change_seq: 2, completion_seq: 1 })]);
    h.streams[0]!.emit({ event: "pane.agent_status_changed", data: {} });
    await flushMicrotasks();
    expect(overviewSub.pushed).toHaveLength(2);
    expect(overviewSub.pushed[1]!.workspaces[0]!.tabs[0]!.agents[0]!.finishedUnseen).toBe(true);
    expect(notifications).toHaveLength(1);

    // Open mux.pane.viewing subscription: synchronous void return, clears unseen dot, triggers overview push!
    await vi.advanceTimersByTimeAsync(100);
    const viewing = h.subscribeViewing({ terminalId: "tmux:%1", clientId: "viewer-1" });
    expect(viewing.ret).toBeUndefined();
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(true);

    await flushMicrotasks();
    expect(viewing.pushed).toEqual([{ cleared: true }]);
    expect(overviewSub.pushed).toHaveLength(3);
    expect(overviewSub.pushed[2]!.workspaces[0]!.tabs[0]!.agents[0]!.finishedUnseen).toBe(false);

    // Advance WELL past DEFAULT_VIEWER_LEASE_TTL_MS (45s) with ZERO renewal: lease is still active!
    await vi.advanceTimersByTimeAsync(DEFAULT_VIEWER_LEASE_TTL_MS * 3);
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(true);

    // Another full turn completes while viewer is still connected -> suppressed for both unseen and notifications (#223)!
    h.setAgents([makeAgent({ agent_status: "working", state_change_seq: 3, completion_seq: 1 })]);
    h.streams[0]!.emit({ event: "pane.agent_status_changed", data: {} });
    await vi.advanceTimersByTimeAsync(100);
    h.setAgents([makeAgent({ agent_status: "idle", state_change_seq: 4, completion_seq: 2 })]);
    h.streams[0]!.emit({ event: "pane.agent_status_changed", data: {} });
    await vi.advanceTimersByTimeAsync(100);

    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" }, FAKE_HARNESS_ID)).toBe(false);
    expect(notifications).toHaveLength(1);

    // Releasing the subscription drops the lease and invalidates baseline signals (no false dot on next poll).
    viewing.abort();
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(false);
    h.streams[0]!.emit({ event: "pane.updated", data: {} });
    await vi.advanceTimersByTimeAsync(100);
    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" }, FAKE_HARNESS_ID)).toBe(false);

    // A NEW turn completing after release DOES mark unseen and notify.
    h.setAgents([makeAgent({ agent_status: "working", state_change_seq: 5, completion_seq: 2 })]);
    h.streams[0]!.emit({ event: "pane.agent_status_changed", data: {} });
    await vi.advanceTimersByTimeAsync(100);
    h.setAgents([makeAgent({ agent_status: "idle", state_change_seq: 6, completion_seq: 3 })]);
    h.streams[0]!.emit({ event: "pane.agent_status_changed", data: {} });
    await vi.advanceTimersByTimeAsync(100);
    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" }, FAKE_HARNESS_ID)).toBe(true);
    expect(notifications).toHaveLength(2);
  });

  it("validates required target, resolves agentId asynchronously with owner check, and handles abort-before-resolve safely", async () => {
    const h = createHarness({
      chats: [{ id: "pa-1", provider: `mux-${FAKE_HARNESS_ID}`, terminalId: "tmux:%1" }],
    });
    stops.push(h.stop);

    // Missing both terminalId and agentId throws synchronously.
    expect(() => h.subscribeViewing({ clientId: "c-1" })).toThrow(/requires terminalId or agentId/i);

    // Mark terminal unseen first.
    h.finishedUnseen.observePane({ terminalId: "tmux:%1", sessionRef: { kind: "id", value: "sess-1" }, status: "working" });
    h.finishedUnseen.observePane({ terminalId: "tmux:%1", sessionRef: { kind: "id", value: "sess-1" }, status: "idle" });
    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" })).toBe(true);

    // Defer muxChats resolution to test synchronous agent:<id> lease + abort-before-resolve safety.
    let resolveLookup!: (value: unknown) => void;
    h.setListChatsOverride(() => new Promise((resolve) => { resolveLookup = resolve; }));

    const abortedEarly = h.subscribeViewing({ agentId: "pa-1", clientId: "c-early" });
    // Agent lease is held synchronously before lookup completes.
    expect(h.finishedUnseen.isViewing("tmux:%1", "pa-1")).toBe(true);
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(false);

    // Let `finishedUnseen.load()` settle so `paseo.agents.list()` is in-flight, then abort BEFORE it resolves!
    await flushMicrotasks(4);
    abortedEarly.abort();
    expect(h.finishedUnseen.isViewing("tmux:%1", "pa-1")).toBe(false);

    resolveLookup({
      entries: [makeChatEntry({ id: "pa-1", provider: `mux-${FAKE_HARNESS_ID}`, terminalId: "tmux:%1" })],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await flushMicrotasks();

    // Must NOT attach terminal lease, must NOT clear unseen dot, must NOT push after abort!
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(false);
    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" })).toBe(true);
    expect(abortedEarly.pushed).toHaveLength(0);

    // Now test normal async resolution (with fresh store cache reset by using pa-2).
    h.setListChatsOverride(null);
    h.setChats([makeChatEntry({ id: "pa-2", provider: `mux-${FAKE_HARNESS_ID}`, terminalId: "tmux:%1" })]);
    const resolvedSub = h.subscribeViewing({ agentId: "pa-2", clientId: "c-ok" });
    await flushMicrotasks();
    expect(resolvedSub.pushed).toEqual([{ cleared: true }]);
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(true);
    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" })).toBe(false);
    resolvedSub.abort();

    // Owner check: once overview reconciles tmux:%1 to pa-2, viewing a stale chat pa-stale bound to tmux:%1 must NOT lease or clear it!
    await h.handlers.get(muxOverviewRpc.name)!({}, { paseo: h.paseo });
    h.finishedUnseen.observePane({ terminalId: "tmux:%1", sessionRef: { kind: "id", value: "sess-1" }, status: "working" });
    h.finishedUnseen.observePane({ terminalId: "tmux:%1", sessionRef: { kind: "id", value: "sess-1" }, status: "idle" });
    h.setChats([makeChatEntry({ id: "pa-stale", provider: `mux-${FAKE_HARNESS_ID}`, terminalId: "tmux:%1" })]);
    const staleSub = h.subscribeViewing({ agentId: "pa-stale", clientId: "c-stale" });
    await flushMicrotasks();
    expect(staleSub.pushed).toEqual([{ cleared: false }]);
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(false);
    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" })).toBe(true);
    staleSub.abort();
  });

  it("supports settled: true baseline advancement, enforces viewer caps synchronously, and releases all leases on stop()", async () => {
    expect(MAX_VIEWER_SUBSCRIPTIONS).toBe(128);
    expect(MAX_VIEWER_SUBSCRIPTIONS_PER_CLIENT).toBe(32);

    const h = createHarness({
      maxViewerSubscriptions: 3,
      maxViewerSubscriptionsPerClient: 2,
    });
    stops.push(h.stop);

    // Pane baseline is stale `working`: opening viewing with `settled: true` advances baseline to `done`.
    h.finishedUnseen.observePane({ terminalId: "tmux:%1", sessionRef: { kind: "id", value: "sess-1" }, status: "working" });
    const v1 = h.subscribeViewing({ terminalId: "tmux:%1", settled: true, clientId: "c-1" });
    v1.abort();
    // Subsequent `idle` observation must NOT raise a false unseen dot.
    expect(h.finishedUnseen.observePane({ terminalId: "tmux:%1", sessionRef: { kind: "id", value: "sess-1" }, status: "idle" })).toBe(false);
    expect(h.finishedUnseen.isUnseen("tmux:%1", { kind: "id", value: "sess-1" })).toBe(false);

    // Cap enforcement: per-client limit = 2, global limit = 3.
    const a1 = h.subscribeViewing({ terminalId: "tmux:%1", clientId: "c-1" });
    const a2 = h.subscribeViewing({ terminalId: "tmux:%2", clientId: "c-1" });
    expect(() => h.subscribeViewing({ terminalId: "tmux:%3", clientId: "c-1" })).toThrow(/limit 2/i);
    // Rejected subscription must NOT have acquired a lease on tmux:%3.
    expect(h.finishedUnseen.isViewing("tmux:%3")).toBe(false);

    const b1 = h.subscribeViewing({ terminalId: "tmux:%3", clientId: "c-2" });
    expect(() => h.subscribeViewing({ terminalId: "tmux:%4", clientId: "c-3" })).toThrow(/limit 3/i);
    expect(h.finishedUnseen.isViewing("tmux:%4")).toBe(false);

    // Plugin shutdown releases all active viewer leases cleanly.
    h.stop();
    expect(h.finishedUnseen.isViewing("tmux:%1")).toBe(false);
    expect(h.finishedUnseen.isViewing("tmux:%2")).toBe(false);
    expect(h.finishedUnseen.isViewing("tmux:%3")).toBe(false);
    a1.abort();
    a2.abort();
    b1.abort();
  });
});

describe("FinishedUnseenStore.onChange & subscriptionLeases lifecycle", () => {
  it("fires onChange on add/clear/prune/dropSessionlessEntries and prunes dead terminal subscriptionLeases", () => {
    let clock = 10_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    let changes = 0;
    const unsub = store.onChange(() => { changes += 1; });

    const ref1 = { kind: "id" as const, value: "s1" };
    // First sight does not mutate entries -> 0 changes.
    store.observePane({ terminalId: "tmux:%1", sessionRef: ref1, status: "working" });
    expect(changes).toBe(0);

    // observePane adds unseen entry -> 1 change.
    store.observePane({ terminalId: "tmux:%1", sessionRef: ref1, status: "idle" });
    expect(changes).toBe(1);

    // clearTerminal removes entry -> 2 changes; second clear is no-op.
    expect(store.clearTerminal("tmux:%1")).toBe(true);
    expect(changes).toBe(2);
    expect(store.clearTerminal("tmux:%1")).toBe(false);
    expect(changes).toBe(2);

    // markTurnCompleted adds entry -> 3 changes.
    expect(store.markTurnCompleted("tmux:%1", ref1)).toBe(true);
    expect(changes).toBe(3);

    // Subscription lease on dead terminal is pruned while agent lease remains intact.
    const lease = store.acquireViewingLease({ terminalId: "tmux:%2", agentId: "pa-2", leaseId: "l-1" });
    expect(store.isViewing("tmux:%2")).toBe(true);
    expect(store.isViewing("tmux:%other", "pa-2")).toBe(true);

    // Prune with empty live list removes tmux:%1 unseen entry (4 changes) and tmux:%2 terminal lease.
    expect(store.prune([], "all")).toBe(1);
    expect(changes).toBe(4);
    expect(store.isViewing("tmux:%2")).toBe(false);
    expect(store.isViewing("tmux:%other", "pa-2")).toBe(true);
    lease.release();
    expect(store.isViewing("tmux:%other", "pa-2")).toBe(false);

    // dropSessionlessEntries fires onChange when returning from stale plain pane.
    store.observePane({ terminalId: "tmux:%9", sessionRef: null, status: "working", agentKind: "fake" });
    store.observePane({ terminalId: "tmux:%9", sessionRef: null, status: "idle", agentKind: "fake" });
    expect(changes).toBe(5);
    store.prune([{ terminalId: "tmux:%9", sessionRef: null, plain: true }], "all");
    clock += 60_000;
    store.observePane({ terminalId: "tmux:%9", sessionRef: null, status: "idle", agentKind: "fake" });
    expect(changes).toBe(6);

    unsub();
    store.markTurnCompleted("tmux:%1", ref1);
    expect(changes).toBe(6);
  });
});

describe("BackendRegistry.onSettingsChange", () => {
  it("fires on any reconciled settings change including non-backend flags", async () => {
    const initial: MuxSettingsValues = muxSettings.schema.parse({
      backendMode: "auto",
      defaultLaunchBackend: "auto",
      notificationsEnabled: true,
      enableClaude: true,
    });
    let current: SettingsState<MuxSettingsValues> = { status: "ready", values: initial };
    let pushFn: ((state: SettingsState<MuxSettingsValues>) => void) | null = null;
    const source: SettingsSource<MuxSettingsValues> = {
      read: async () => current,
      subscribe: (listener) => {
        pushFn = listener;
        return () => { pushFn = null; };
      },
    };

    let invalidations = 0;
    let settingsChanges = 0;
    const registry = createBackendRegistry({
      settings: source,
      debounceMs: 0,
      onInvalidate: () => { invalidations += 1; },
      onSettingsChange: () => { settingsChanges += 1; },
    });
    try {
      // Initial read establishes baseline without firing change notifications.
      await registry.readSettings();
      expect(invalidations).toBe(0);
      expect(settingsChanges).toBe(0);

      // Identical values push does not fire.
      pushFn!({ status: "ready", values: { ...initial } });
      expect(settingsChanges).toBe(0);

      // Toggling a non-backend setting (`notificationsEnabled` / `defaultLaunchBackend` / harness flag) fires onSettingsChange WITHOUT backend invalidation!
      const updated = muxSettings.schema.parse({
        ...initial,
        notificationsEnabled: false,
        defaultLaunchBackend: "tmux",
        enableClaude: false,
      });
      current = { status: "ready", values: updated };
      pushFn!(current);
      expect(invalidations).toBe(0);
      expect(settingsChanges).toBe(1);

      // Changing backendMode fires both onInvalidate and onSettingsChange.
      const modeChanged = muxSettings.schema.parse({ ...updated, backendMode: "tmux" });
      current = { status: "ready", values: modeChanged };
      pushFn!(current);
      expect(invalidations).toBe(1);
      expect(settingsChanges).toBe(2);
    } finally {
      registry.stop();
    }
  });
});
