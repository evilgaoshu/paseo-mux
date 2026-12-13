import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { classifyHcStatusState, mapHcStatusState } from "../server/herdr-core/parse.js";
import { resetLogRateLimitsForTests } from "../server/log.js";
import { createMuxNotifier } from "../server/notifications.js";
import { observability } from "../server/observability.js";
import { createPaneSeenNegativeCache } from "../server/rpc-pane-seen.js";
import { buildInspectedBlock } from "../server/rex/block-inspect.js";
import { RexBlockRegistry, resolveRexCoreConfig } from "../server/rex/core.js";
import { classifyRexProgramStatus, mapRexProgramStatus } from "../server/rex/parse-inspect.js";
import { classifyTmuxScreenStatus, detectTmuxScreenStatus, TmuxStateTracker } from "../server/tmux/detect.js";
import { diagnosticsSchema, muxDiagnosticsRpc, muxOverviewRpc, muxPaneSeenRpc, muxPaneViewingSub, type Diagnostics } from "../shared/rpc.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { FakeBackend } from "./fake-backend.js";
import { auditPluginLogs } from "./support/e2e-log-gate.js";
import { registerSocketRpcs, type SocketRpcDeps } from "./support/socket-backend.js";

function captureConsoleLogs(): {
  entries: Array<{ stream: "stdout" | "stderr"; message: string }>;
  lines: () => string[];
} {
  const entries: Array<{ stream: "stdout" | "stderr"; message: string }> = [
    { stream: "stdout", message: "Plugin ready" },
  ];
  vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
    entries.push({ stream: "stdout", message: String(msg) });
  });
  vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
    entries.push({ stream: "stderr", message: String(msg) });
  });
  return {
    entries,
    lines: () => entries.slice(1).map((e) => e.message),
  };
}

let savedDebugEnv: string | undefined;

beforeEach(() => {
  savedDebugEnv = process.env.PASEO_MUX_DEBUG;
  process.env.PASEO_MUX_DEBUG = "unseen,poller,notify,status";
  observability.reset();
  resetLogRateLimitsForTests();
});

afterEach(() => {
  if (savedDebugEnv === undefined) {
    delete process.env.PASEO_MUX_DEBUG;
  } else {
    process.env.PASEO_MUX_DEBUG = savedDebugEnv;
  }
  vi.restoreAllMocks();
  observability.reset();
  resetLogRateLimitsForTests();
});

describe("Area 6 observability: FinishedUnseenStore & viewer leases", () => {
  it("logs finished_unseen_marked and increments counters for all four triggers, logs suppression, clear, overflow, and notify errors", () => {
    const cap = captureConsoleLogs();
    let nowMs = 10_000;
    const store = new FinishedUnseenStore({ now: () => nowMs, viewerLeaseTtlMs: 5_000, maxEntries: 3 });

    // 1. statusCompleted (working -> idle)
    store.observePane({ terminalId: "tmux:%1", sessionRef: null, status: "working" });
    expect(store.observePane({ terminalId: "tmux:%1", sessionRef: null, status: "idle" })).toBe(true);

    // 2. seqCompleted (idle -> idle with completionSeq advance)
    store.observePane({ terminalId: "tmux:%2", sessionRef: null, status: "idle", completionSeq: 1 });
    expect(store.observePane({ terminalId: "tmux:%2", sessionRef: null, status: "idle", completionSeq: 2 })).toBe(true);

    // 3. assistantCompleted (idle -> idle with lastAssistantAt advance)
    store.observePane({
      terminalId: "tmux:%3",
      sessionRef: null,
      status: "idle",
      lastAssistantAt: "2026-12-13T10:00:00.000Z",
    });
    expect(
      store.observePane({
        terminalId: "tmux:%3",
        sessionRef: null,
        status: "idle",
        lastAssistantAt: "2026-12-13T10:01:00.000Z",
      }),
    ).toBe(true);

    // 4. markTurnCompleted (also triggers overflow eviction since maxEntries=3)
    expect(store.markTurnCompleted("tmux:%4", null)).toBe(true);

    // 5. Suppressed by active viewer lease (both observePane and markTurnCompleted)
    store.setViewing({ terminalId: "tmux:%5", viewerId: "v1", viewing: true });
    store.observePane({ terminalId: "tmux:%5", sessionRef: null, status: "working" });
    expect(store.observePane({ terminalId: "tmux:%5", sessionRef: null, status: "idle" })).toBe(false);

    const subLease = store.acquireViewingLease({ terminalId: "tmux:%6", agentId: "agent-6", leaseId: "sub-1" });
    expect(store.markTurnCompleted("tmux:%6", null, "agent-6")).toBe(false);

    // diagnosticsSummary reflects active TTL lease, unique subscription lease, and unseen count (3 after eviction)
    expect(store.diagnosticsSummary()).toEqual({
      activeViewerLeases: 1,
      activeSubscriptionLeases: 1,
      unseenCount: 3,
    });

    // Advance past TTL -> expired TTL lease is pruned in diagnosticsSummary
    nowMs += 6_000;
    expect(store.diagnosticsSummary()).toEqual({
      activeViewerLeases: 0,
      activeSubscriptionLeases: 1,
      unseenCount: 3,
    });
    subLease.release();
    expect(store.diagnosticsSummary()).toEqual({
      activeViewerLeases: 0,
      activeSubscriptionLeases: 0,
      unseenCount: 3,
    });

    // Clear logs finished_unseen_cleared and throwing onChange listener logs finished_unseen_notify_failed
    const badErr = Object.assign(new Error("canary-listener-detail"), { code: "EPIPE" });
    const unsub = store.onChange(() => {
      throw badErr;
    });
    expect(store.clearTerminal("tmux:%4")).toBe(true);
    unsub();

    const snap = observability.snapshot();
    expect(snap?.unseen?.triggers).toEqual({
      statusCompleted: 1,
      seqCompleted: 1,
      assistantCompleted: 1,
      markTurnCompleted: 1,
    });

    const lines = cap.lines();
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=info event=finished_unseen_marked terminalId=tmux:%1 trigger=statusCompleted status=idle prevStatus=working"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=info event=finished_unseen_marked terminalId=tmux:%2 trigger=seqCompleted"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=info event=finished_unseen_marked terminalId=tmux:%3 trigger=assistantCompleted"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=info event=finished_unseen_marked terminalId=tmux:%4 trigger=markTurnCompleted"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=warn event=finished_unseen_overflow_evicted count=1"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=debug event=finished_unseen_suppressed terminalId=tmux:%5 trigger=statusCompleted reason=active_viewer"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=debug event=finished_unseen_suppressed terminalId=tmux:%6 trigger=markTurnCompleted reason=active_viewer"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=debug event=finished_unseen_cleared terminalId=tmux:%4 cleared=true"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=warn event=finished_unseen_notify_failed errorCode=EPIPE"))).toBe(true);
    expect(lines.join("\n")).not.toContain("canary-listener-detail");
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });
});

describe("Area 6 observability: PaneSeenNegativeCache & pane.seen/viewing RPCs", () => {
  it("records negative cache hits, logs rate-limited hit/miss events, and tracks activeSize", () => {
    const cap = captureConsoleLogs();
    let nowMs = 1_000;
    const cache = createPaneSeenNegativeCache(() => nowMs);

    expect(cache.isCached("agent-miss-1")).toBe(false);
    expect(cache.activeSize()).toBe(0);

    cache.recordMiss("agent-miss-1");
    expect(cache.size).toBe(1);
    expect(cache.activeSize()).toBe(1);

    expect(cache.isCached("agent-miss-1")).toBe(true);
    expect(cache.isCached("agent-miss-1")).toBe(true);
    expect(observability.snapshot()?.unseen?.negativeCacheHits).toBe(2);

    // Expire past initial 15s TTL but within streak grace -> activeSize drops to 0
    nowMs += 20_000;
    expect(cache.activeSize()).toBe(0);
    expect(cache.isCached("agent-miss-1")).toBe(false);

    const lines = cap.lines();
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=debug event=pane_seen_negative_cache_miss") && l.includes("misses=1 ttlMs=15000"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=debug event=pane_seen_negative_cache_hit keyHash="))).toBe(true);
    expect(lines.join("\n")).not.toContain("agent-miss-1");
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("logs owner mismatch, subscription cap rejections, and lookup failures on mux.pane.seen / mux.pane.viewing", async () => {
    const cap = captureConsoleLogs();
    const fake = await FakeBackend.create();
    const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    const stop = registerSocketRpcs(
      { handle: ((c: { name: string }, h: (input: unknown, ctx: unknown) => unknown) => { handlers.set(c.name, h); }) as never },
      {
        socketPath: fake.socketPath,
        readSettings: async () => ({ piEnabled: true }),
        harnesses: [piAdapter],
        maxViewerSubscriptions: 1,
      },
    );
    try {
      // Trigger muxChats lookup failure in mux.pane.seen
      const failErr = Object.assign(new Error("canary-paseo-list-error"), { code: "ECONNRESET" });
      await handlers.get(muxPaneSeenRpc.name)!(
        { agentId: "missing-agent", viewing: true },
        { paseo: { agents: { list: async () => { throw failErr; } } } },
      );

      // Trigger subscription limit reached on mux.pane.viewing
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      handlers.get(muxPaneViewingSub.name)!(
        { terminalId: "tmux:%1", clientId: "c1" },
        { signal: ac1.signal, push: () => {}, paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } } },
      );
      expect(() =>
        handlers.get(muxPaneViewingSub.name)!(
          { terminalId: "tmux:%2", clientId: "c2" },
          { signal: ac2.signal, push: () => {}, paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } } },
        ),
      ).toThrow(/Too many viewer subscriptions/);
      ac1.abort();

      const lines = cap.lines();
      expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=warn event=pane_seen_chats_failed errorCode=ECONNRESET"))).toBe(true);
      expect(lines.some((l) => l.includes("[paseo-mux:unseen] level=warn event=pane_viewing_limit_reached scope=global active=1 limit=1"))).toBe(true);
      expect(lines.join("\n")).not.toContain("canary-paseo-list-error");
      expect(auditPluginLogs(cap.entries)).toEqual([]);
    } finally {
      stop();
      await fake.close();
    }
  });
});

describe("Area 6 observability: StatePoller mode transitions & mux.diagnostics wiring", () => {
  it("transitions stopped -> foreground -> background -> stopped, logs state_poller_mode, and surfaces unseen + per-pane fields in mux.diagnostics", async () => {
    const cap = captureConsoleLogs();
    const fake = await FakeBackend.create();
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    let clock = 100_000;
    const finishedUnseen = new FinishedUnseenStore({ now: () => clock });
    const noChats = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };

    let agentStatus: "working" | "idle" = "working";
    fake.reply("workspace.list", { type: "workspace_list", workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, agent_status: "idle" }] });
    fake.reply("tab.list", { type: "tab_list", tabs: [{ tab_id: "t1", workspace_id: "w1", number: 1, label: "one", focused: true, agent_status: "idle" }] });
    fake.reply("pane.list", { type: "pane_list", panes: [{ pane_id: "p1", terminal_id: "tmux:%1", workspace_id: "w1", tab_id: "t1", focused: true, cwd: "/work", agent_status: "idle", revision: 1 }] });
    fake.handle("agent.list", (req, stream) => {
      stream.end(
        `${JSON.stringify({
          id: req.id,
          result: {
            type: "agent_list",
            agents: [{
              terminal_id: "tmux:%1", name: "demo", agent: "pi", agent_status: agentStatus,
              workspace_id: "w1", tab_id: "t1", pane_id: "p1", focused: true, cwd: "/work", revision: 1,
            }],
          },
        })}\n`,
      );
    });

    const deps: SocketRpcDeps = {
      socketPath: fake.socketPath,
      now: () => clock,
      statePollMs: 50,
      statePollLeaseMs: 25,
      backgroundStatePollMs: 50,
      readSettings: async () => ({ piEnabled: true, notificationsEnabled: true }),
      harnesses: [piAdapter],
      finishedUnseen,
      notifications: { send: async () => ({ delivered: true } as never) },
      companionStatus: async () => ({ state: "missing" }),
      paseoUsageGuard: async () => ({ configPath: "/tmp/cfg.json", usageEnabled: false, safe: true, warning: null }),
      readObservabilityDiagnostics: (live) => observability.snapshot(live),
    };
    const stop = registerSocketRpcs(
      { handle: ((c: { name: string }, h: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      deps,
    );

    try {
      // Wait for initial syncBackground({ baselineNow: true }) to settle -> background mode
      await vi.waitFor(async () => {
        const d = diagnosticsSchema.parse(await handlers.get(muxDiagnosticsRpc.name)!({}, { paseo: noChats })) as Diagnostics;
        expect(d.observability?.unseen?.pollerMode).toBe("background");
      });

      // Call mux.overview (renewPollLease=true) -> upgrades to foreground
      await handlers.get(muxOverviewRpc.name)!({}, { paseo: noChats });

      // Transition pane working -> idle so finishedUnseen becomes true
      agentStatus = "idle";
      await handlers.get(muxOverviewRpc.name)!({}, { paseo: noChats });

      // Add a viewer lease on another pane so activeViewerLeases > 0 in diagnostics
      finishedUnseen.setViewing({ terminalId: "tmux:%9", viewerId: "viewer-a", viewing: true });

      const diagForeground = diagnosticsSchema.parse(
        await handlers.get(muxDiagnosticsRpc.name)!({}, { paseo: noChats }),
      ) as Diagnostics;
      expect(diagForeground.observability?.unseen).toMatchObject({
        pollerMode: "foreground",
        activeViewerLeases: 1,
        activeSubscriptionLeases: 0,
        unseenCount: 1,
        triggers: { statusCompleted: 1, seqCompleted: 0, assistantCompleted: 0, markTurnCompleted: 0 },
      });
      expect(diagForeground.agents).toEqual([
        expect.objectContaining({ paneId: "p1", status: "idle", finishedUnseen: true }),
      ]);

      // Advance clock past foreground lease (25ms) -> timer downgrades to stopped -> background
      clock += 100;
      await vi.waitFor(async () => {
        const d = diagnosticsSchema.parse(await handlers.get(muxDiagnosticsRpc.name)!({}, { paseo: noChats })) as Diagnostics;
        expect(d.observability?.unseen?.pollerMode).toBe("background");
      });

      // Stopping management RPCs transitions poller to stopped
      stop();
      const diagStopped = diagnosticsSchema.parse(
        await handlers.get(muxDiagnosticsRpc.name)!({}, { paseo: noChats }),
      ) as Diagnostics;
      expect(diagStopped.observability?.unseen?.pollerMode).toBe("stopped");

      const lines = cap.lines();
      expect(lines.some((l) => l.includes("[paseo-mux:poller] level=info event=state_poller_mode mode=background prevMode=stopped"))).toBe(true);
      expect(lines.some((l) => l.includes("[paseo-mux:poller] level=info event=state_poller_mode mode=foreground prevMode=background"))).toBe(true);
      expect(lines.some((l) => l.includes("[paseo-mux:poller] level=info event=state_poller_mode mode=stopped prevMode=background"))).toBe(true);
      expect(auditPluginLogs(cap.entries)).toEqual([]);
    } finally {
      stop();
      await fake.close();
    }
  });
});

describe("Area 6 observability: createMuxNotifier", () => {
  it("logs dispatch, armed, suppression, and send failures without leaking canary title/body/cwd", async () => {
    const cap = captureConsoleLogs();
    const sent: unknown[] = [];
    let failMode: "none" | "sync" | "async" = "none";

    const notifier = createMuxNotifier({
      send: (payload) => {
        sent.push(payload);
        if (failMode === "sync") {
          throw Object.assign(new Error("canary-sync-err-detail"), { code: "EACCES" });
        }
        if (failMode === "async") {
          return Promise.reject(Object.assign(new Error("canary-async-err-detail"), { code: "ETIMEDOUT" }));
        }
        return { delivered: true } as never;
      },
      isViewing: (tid) => tid === "tmux:%view",
      isHandledByHost: (tid) => tid === "tmux:%host",
    });

    // Baseline scope so first-seen blocked arms pendingBlockedConfirm
    notifier.prune([], "all");

    const canaryInput = {
      title: "canary-title-payroll-42",
      cwd: "/work/canary-folder-payroll-99",
      harness: "Claude Code",
      agentKind: "claude",
      sessionRef: null,
      notificationsEnabled: true,
    };

    // 1. Arming blocked confirmation on newly appearing blocked pane
    expect(
      notifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%1",
        status: "blocked",
        newlyFinishedUnseen: false,
      }),
    ).toBe(false);

    // 2. Second blocked sample dispatches notification
    expect(
      notifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%1",
        status: "blocked",
        newlyFinishedUnseen: false,
      }),
    ).toBe(true);

    // 3. Suppressions: disabled, viewing, handled_by_host, no_sender
    notifier.observePane({ ...canaryInput, terminalId: "tmux:%dis", status: "working", newlyFinishedUnseen: false });
    expect(
      notifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%dis",
        status: "idle",
        newlyFinishedUnseen: true,
        notificationsEnabled: false,
      }),
    ).toBe(false);

    notifier.observePane({ ...canaryInput, terminalId: "tmux:%view", status: "working", newlyFinishedUnseen: false });
    expect(
      notifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%view",
        status: "idle",
        newlyFinishedUnseen: true,
      }),
    ).toBe(false);

    notifier.observePane({ ...canaryInput, terminalId: "tmux:%host", status: "working", newlyFinishedUnseen: false });
    expect(
      notifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%host",
        status: "idle",
        newlyFinishedUnseen: true,
      }),
    ).toBe(false);

    const noSenderNotifier = createMuxNotifier({});
    noSenderNotifier.observePane({ ...canaryInput, terminalId: "tmux:%nosend", status: "working", newlyFinishedUnseen: false });
    expect(
      noSenderNotifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%nosend",
        status: "idle",
        newlyFinishedUnseen: true,
      }),
    ).toBe(false);

    // 4. Sync send failure
    failMode = "sync";
    notifier.observePane({ ...canaryInput, terminalId: "tmux:%sync", status: "working", newlyFinishedUnseen: false });
    expect(
      notifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%sync",
        status: "idle",
        newlyFinishedUnseen: true,
      }),
    ).toBe(false);

    // 5. Async send failure
    failMode = "async";
    notifier.observePane({ ...canaryInput, terminalId: "tmux:%async", status: "working", newlyFinishedUnseen: false });
    expect(
      notifier.observePane({
        ...canaryInput,
        terminalId: "tmux:%async",
        status: "idle",
        newlyFinishedUnseen: true,
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 10));

    expect(sent).toHaveLength(3);
    const lines = cap.lines();
    const joined = lines.join("\n");
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=debug event=notification_blocked_armed terminalId=tmux:%1 agentKind=claude"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=info event=notification_dispatched kind=blocked terminalId=tmux:%1 agentKind=claude"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=debug event=notification_suppressed kind=finished terminalId=tmux:%dis reason=disabled"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=debug event=notification_suppressed kind=finished terminalId=tmux:%view reason=viewing"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=debug event=notification_suppressed kind=finished terminalId=tmux:%host reason=handled_by_host"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=debug event=notification_suppressed kind=finished terminalId=tmux:%nosend reason=no_sender"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=warn event=notification_send_failed kind=finished terminalId=tmux:%sync errorCode=EACCES"))).toBe(true);
    expect(lines.some((l) => l.includes("[paseo-mux:notify] level=warn event=notification_send_failed kind=finished terminalId=tmux:%async errorCode=ETIMEDOUT"))).toBe(true);

    // Hard privacy assertions: no title, body, cwd, or raw error message ever logged
    for (const canary of [
      "canary-title-payroll-42",
      "canary-folder-payroll-99",
      "canary-sync-err-detail",
      "canary-async-err-detail",
      "Waiting for approval",
      "Turn completed",
    ]) {
      expect(joined).not.toContain(canary);
    }
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });
});

describe("Area 6 observability: all 3 sibling backend status classifiers", () => {
  it("classifies tmux screen status with static rule IDs, logs only on transitions, and leaks zero screen text", () => {
    const cap = captureConsoleLogs();
    const screenCanary = "canary-screen-payload-777";

    expect(classifyTmuxScreenStatus("claude", `${screenCanary}\nDo you want to proceed?\n1. Yes\n2. No\nEsc to cancel`)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });
    expect(classifyTmuxScreenStatus("codex", `${screenCanary}\n❯ 1. Option A\n  2. Option B`)).toEqual({
      status: "blocked",
      rule: "selection_menu",
    });
    expect(classifyTmuxScreenStatus("claude", `${screenCanary}\nesc to cancel`)).toEqual({
      status: "working",
      rule: "esc_cancel_footer",
    });
    expect(classifyTmuxScreenStatus("claude", `${screenCanary}\n⠋ Thinking...`)).toEqual({
      status: "working",
      rule: "braille_spinner",
    });
    expect(classifyTmuxScreenStatus("claude", `${screenCanary}\nStreaming output`, { changedSinceLastSample: true })).toEqual({
      status: "working",
      rule: "screen_changed",
    });
    expect(classifyTmuxScreenStatus("claude", `${screenCanary}\n❯ `)).toEqual({
      status: "idle",
      rule: "idle_prompt",
    });
    expect(classifyTmuxScreenStatus("claude", `${screenCanary}\nQuiet output`)).toEqual({
      status: "idle",
      rule: "idle_default",
    });
    // detectTmuxScreenStatus delegates to classifyTmuxScreenStatus
    expect(detectTmuxScreenStatus("claude", `${screenCanary}\n⠋ Thinking...`)).toBe("working");

    // TmuxStateTracker logs only on status transitions
    const tracker = new TmuxStateTracker();
    tracker.observe("tmux:%1", "claude", `${screenCanary}\n⠋ Thinking...`);
    const countAfterFirst = cap.lines().length;
    expect(countAfterFirst).toBe(1);
    expect(cap.lines()[0]).toContain("[paseo-mux:status] level=debug event=tmux_status_classified paneId=tmux:%1 prevStatus=unknown status=working rule=braille_spinner");

    // Same status again -> no new log line
    tracker.observe("tmux:%1", "claude", `${screenCanary}\n⠙ Still thinking...`);
    expect(cap.lines().length).toBe(countAfterFirst);

    // Status transitions working -> idle -> logs transition with idle_prompt
    tracker.observe("tmux:%1", "claude", `${screenCanary}\nDone.\n❯ `);
    expect(cap.lines().length).toBe(countAfterFirst + 1);
    expect(cap.lines().at(-1)).toContain("[paseo-mux:status] level=debug event=tmux_status_classified paneId=tmux:%1 prevStatus=working status=idle rule=idle_prompt");

    // Hook-first override logs rule=hook_first while preserving screenStatus
    const hookRes = tracker.observe("tmux:%1", "claude", `${screenCanary}\nDone.\n❯ `, {
      hookStatus: { status: "blocked", latestEvent: "PermissionRequest", latestEventTs: 1000, hasData: true, activePermission: null },
    });
    expect(hookRes.screenStatus).toBe("idle");
    expect(hookRes.state.status).toBe("blocked");
    expect(cap.lines().at(-1)).toContain("[paseo-mux:status] level=debug event=tmux_status_classified paneId=tmux:%1 prevStatus=idle status=blocked rule=hook_first");

    expect(cap.lines().join("\n")).not.toContain(screenCanary);
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("logs rex_status_classified only on transitions and marks hook_first overrides", () => {
    const cap = captureConsoleLogs();
    const config = resolveRexCoreConfig({
      execRex: async () => ({ stdout: "", stderr: "" }),
      preferHookStatus: true,
    });
    const blocks = new RexBlockRegistry();
    const baseState = {
      block: { id: "blk-1", host: null, sessionId: "s1", windowId: "w1", index: 0, focused: true, label: "" },
      pwd: "/tmp",
      titleRaw: null,
      progStatusRecords: new Map(),
      progStatus: { app: "claude", state: "error", kind: "auth" },
      proc: { pane_id: "rex:block:blk-1", shell_pid: 100, foreground_process_group_id: 101, tty: "/dev/ttys001", foreground_processes: [] },
      agentKind: "claude",
      agentSession: null,
      processGeneration: null,
      stale: false,
      lastFreshAt: 1000,
      consecutiveFailures: 0,
    };

    buildInspectedBlock({ config, blocks }, baseState);
    expect(cap.lines()).toHaveLength(1);
    expect(cap.lines()[0]).toContain("[paseo-mux:status] level=debug event=rex_status_classified paneId=rex:block:blk-1 prevStatus=unknown status=blocked rule=osc_error_with_kind_blocked");

    // Repeated same status -> silent
    buildInspectedBlock({ config, blocks }, baseState);
    expect(cap.lines()).toHaveLength(1);

    // Transition to idle, then hook-first override to working
    buildInspectedBlock({ config, blocks }, { ...baseState, progStatus: { app: "claude", state: "idle" } });
    expect(cap.lines().at(-1)).toContain("[paseo-mux:status] level=debug event=rex_status_classified paneId=rex:block:blk-1 prevStatus=blocked status=idle rule=osc_idle");

    buildInspectedBlock(
      { config, blocks },
      { ...baseState, progStatus: { app: "claude", state: "idle" } },
      undefined,
      {
        hook: { status: "working", latestEvent: "UserPromptSubmit", latestEventTs: 2000, hasData: true, activePermission: null },
        fallbackReason: null,
      },
    );
    expect(cap.lines().at(-1)).toContain("[paseo-mux:status] level=debug event=rex_status_classified paneId=rex:block:blk-1 prevStatus=idle status=working rule=hook_first");
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("contribute() merges both observability.sessions (#369) and observability.unseen in mux.diagnostics", async () => {
    vi.spyOn(OpenSessions.prototype, "sessionCounts").mockReturnValue({
      active: 2,
      readonly: 1,
      connected: 2,
      disconnected: 0,
    });
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = contribute({
      registerProvider: vi.fn(),
      registerSettings: () => ({
        read: async () => ({
          status: "valid",
          values: {
            enablePi: false,
            enableClaude: false,
            enableCodex: false,
            enableAgy: false,
            enableGeneric: false,
            backendMode: "tmux",
            defaultLaunchBackend: "tmux",
            herdrCoreSocketPath: "",
            rexBin: "",
            notificationsEnabled: false,
            compactTimeline: false,
            hookApprovalWaitSeconds: 30,
          },
        }),
        subscribe: () => () => {},
      }),
      addHook: vi.fn(() => () => {}),
      handle: vi.fn((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      }),
    } as unknown as PluginServerContext);
    try {
      observability.recordTransientDisconnect();
      observability.recordUnseenTrigger("statusCompleted");
      const diagHandler = handlers.get(muxDiagnosticsRpc.name)!;
      const diag = diagnosticsSchema.parse(
        await diagHandler({}, { paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } } }),
      ) as Diagnostics;
      expect(diag.observability?.sessions).toMatchObject({
        active: 2,
        readonly: 1,
        connected: 2,
        disconnected: 0,
        transientDisconnects: 1,
      });
      expect(diag.observability?.unseen).toMatchObject({
        pollerMode: "stopped",
        activeViewerLeases: 0,
        activeSubscriptionLeases: 0,
        unseenCount: 0,
        triggers: { statusCompleted: 1, seqCompleted: 0, assistantCompleted: 0, markTurnCompleted: 0 },
      });
    } finally {
      stop();
    }
  });

  it("classifies herdr-core and Rex OSC status rules consistently (including Rex error+kind -> blocked vs herdr-core error -> unknown)", () => {
    // herdr-core sibling
    expect(classifyHcStatusState({ state: "idle" })).toEqual({ status: "idle", rule: "osc_idle" });
    expect(classifyHcStatusState({ state: "working" })).toEqual({ status: "working", rule: "osc_working" });
    expect(classifyHcStatusState({ state: "blocked" })).toEqual({ status: "blocked", rule: "osc_blocked" });
    expect(classifyHcStatusState({ state: "done" })).toEqual({ status: "done", rule: "osc_done" });
    expect(classifyHcStatusState({ state: "error", kind: "auth" })).toEqual({ status: "unknown", rule: "osc_error_unknown" });
    expect(classifyHcStatusState(null)).toEqual({ status: "unknown", rule: "osc_absent" });
    expect(mapHcStatusState({ state: "error", kind: "auth" })).toBe("unknown");

    // Rex sibling
    expect(classifyRexProgramStatus({ state: "idle" })).toEqual({ status: "idle", rule: "osc_idle" });
    expect(classifyRexProgramStatus({ state: "working" })).toEqual({ status: "working", rule: "osc_working" });
    expect(classifyRexProgramStatus({ state: "blocked" })).toEqual({ status: "blocked", rule: "osc_blocked" });
    expect(classifyRexProgramStatus({ state: "done" })).toEqual({ status: "done", rule: "osc_done" });
    expect(classifyRexProgramStatus({ state: "error", kind: "auth" })).toEqual({
      status: "blocked",
      rule: "osc_error_with_kind_blocked",
    });
    expect(classifyRexProgramStatus({ state: "error" })).toEqual({
      status: "idle",
      rule: "osc_error_idle",
    });
    expect(classifyRexProgramStatus(null)).toEqual({ status: "unknown", rule: "osc_absent" });
    expect(mapRexProgramStatus({ state: "error", kind: "auth" })).toBe("blocked");
    expect(mapRexProgramStatus({ state: "error" })).toBe("idle");
  });
});
