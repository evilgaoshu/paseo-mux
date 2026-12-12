import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginNotificationSendInput, PluginNotifications } from "@getpaseo/plugin/server";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import {
  MAX_NOTIFICATION_BODY_LENGTH,
  MAX_NOTIFICATION_KEY_LENGTH,
  MAX_NOTIFICATION_TITLE_LENGTH,
  buildNotificationKey,
  createMuxNotifier,
  type NotifyPaneInput,
} from "../server/notifications.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { persistenceOf } from "../server/binding.js";
import { harnesses } from "../server/harness/registry.js";
import type { PaneBackendClient } from "../server/backend/composite.js";
import { OVERVIEW_SCREEN_ID, parseMuxNotificationData } from "../shared/notifications.js";
import { muxOverviewRpc, muxPaneSeenRpc } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";

function baseInput(overrides: Partial<NotifyPaneInput> = {}): NotifyPaneInput {
  return {
    terminalId: "hc:t1",
    paneId: "hc:p1",
    sessionRef: { kind: "id", value: "sess-1" },
    status: "working",
    agentKind: "claude",
    harness: "Claude Code",
    title: "Fix tests",
    name: "worker-1",
    cwd: "/Users/yue/Repo/paseo-mux",
    paseoAgentId: "pa-1",
    plain: false,
    stateChangeSeq: 1,
    observedAt: 1_000,
    newlyFinishedUnseen: false,
    notificationsEnabled: true,
    ...overrides,
  };
}

function makeSender() {
  const sent: PluginNotificationSendInput[] = [];
  const send = vi.fn(async (input: PluginNotificationSendInput) => {
    sent.push(input);
    return { status: "sent" as const, notificationId: `n-${sent.length}` };
  });
  return { sent, send };
}

describe("MuxNotifier", () => {
  it("suppresses startup notifications on first sight for blocked, idle, and done panes", () => {
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });

    expect(notifier.observePane(baseInput({ terminalId: "hc:t-blocked", status: "blocked" }))).toBe(false);
    expect(notifier.observePane(baseInput({ terminalId: "hc:t-done", status: "done", newlyFinishedUnseen: true }))).toBe(false);
    expect(notifier.observePane(baseInput({ terminalId: "hc:t-idle", status: "idle", newlyFinishedUnseen: true }))).toBe(false);
    expect(notifier.observePane(baseInput({ terminalId: "hc:t-plain", status: "blocked", plain: true }))).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("notifies on working -> blocked and idle -> blocked transitions with stable keys, titles, bodies, and open targets", () => {
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });

    // Local bound pane: working -> blocked
    expect(notifier.observePane(baseInput({ terminalId: "hc:t1", status: "working", stateChangeSeq: 1 }))).toBe(false);
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "hc:t1",
          paneId: "hc:p1",
          status: "blocked",
          title: "π > Fix tests",
          paseoAgentId: "pa-local",
          stateChangeSeq: 2,
        }),
      ),
    ).toBe(true);

    // Repeating blocked does not re-fire
    expect(
      notifier.observePane(
        baseInput({ terminalId: "hc:t1", status: "blocked", paseoAgentId: "pa-local", stateChangeSeq: 2 }),
      ),
    ).toBe(false);

    // Unbound local pane: idle -> blocked
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "tmux:%5",
          paneId: "tmux:%5",
          status: "idle",
          title: null,
          name: "review-pane",
          paseoAgentId: null,
          stateChangeSeq: 1,
        }),
      ),
    ).toBe(false);
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "tmux:%5",
          paneId: "tmux:%5",
          status: "blocked",
          title: null,
          name: "review-pane",
          paseoAgentId: null,
          stateChangeSeq: 2,
        }),
      ),
    ).toBe(true);

    // Remote pane: even if paseoAgentId were present, must open overview screen, not local agent
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "hc:homelab/t9",
          paneId: "hc:homelab/p9",
          status: "working",
          title: null,
          name: null,
          harness: "Codex",
          paseoAgentId: "pa-remote-ignored",
          stateChangeSeq: 1,
        }),
      ),
    ).toBe(false);
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "hc:homelab/t9",
          paneId: "hc:homelab/p9",
          status: "blocked",
          title: null,
          name: null,
          harness: "Codex",
          paseoAgentId: "pa-remote-ignored",
          stateChangeSeq: 2,
        }),
      ),
    ).toBe(true);

    expect(sent).toHaveLength(3);

    expect(sent[0]).toEqual({
      key: "mux:blocked:hc:t1",
      title: "Fix tests needs approval",
      body: "Waiting for approval in paseo-mux · Claude Code",
      open: { type: "agent", agentId: "pa-local" },
      data: { kind: "blocked", terminalId: "hc:t1", agentId: "pa-local", paneId: "hc:p1" },
    });
    expect(parseMuxNotificationData(sent[0]!.data)).toEqual({
      kind: "blocked",
      terminalId: "hc:t1",
      agentId: "pa-local",
      paneId: "hc:p1",
    });

    expect(sent[1]).toEqual({
      key: "mux:blocked:tmux:%5",
      title: "review-pane needs approval",
      body: "Waiting for approval in paseo-mux · Claude Code",
      open: {
        type: "screen",
        screenId: OVERVIEW_SCREEN_ID,
        params: { filter: "blocked", focus: "tmux:%5" },
      },
      data: { kind: "blocked", terminalId: "tmux:%5", paneId: "tmux:%5" },
    });

    expect(sent[2]).toEqual({
      key: "mux:blocked:hc:homelab/t9",
      title: "Codex needs approval",
      body: "Waiting for approval in paseo-mux · Codex · homelab",
      open: {
        type: "screen",
        screenId: OVERVIEW_SCREEN_ID,
        params: { filter: "blocked", focus: "hc:homelab/t9" },
      },
      data: { kind: "blocked", terminalId: "hc:homelab/t9", paneId: "hc:homelab/p9" },
    });
  });

  it("emits finished notifications with stable mux:finished:<tid> key when newlyFinishedUnseen is true", () => {
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });

    expect(notifier.observePane(baseInput({ terminalId: "hc:t2", status: "working", stateChangeSeq: 1 }))).toBe(false);
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "hc:t2",
          paneId: "hc:p2",
          status: "idle",
          paseoAgentId: "pa-2",
          newlyFinishedUnseen: true,
          stateChangeSeq: 2,
        }),
      ),
    ).toBe(true);
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "hc:t2",
          paneId: "hc:p2",
          status: "idle",
          paseoAgentId: "pa-2",
          newlyFinishedUnseen: false,
          stateChangeSeq: 2,
        }),
      ),
    ).toBe(false);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      key: "mux:finished:hc:t2",
      title: "Fix tests finished",
      body: "Turn completed in paseo-mux · Claude Code",
      open: { type: "agent", agentId: "pa-2" },
      data: { kind: "finished", terminalId: "hc:t2", agentId: "pa-2", paneId: "hc:p2" },
    });
  });

  it("suppresses both blocked and finished notifications under local and cross-host viewer leases without retroactive firing", () => {
    let clock = 10_000;
    const store = new FinishedUnseenStore({ now: () => clock });
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({
      send,
      isViewing: (tid, aid) => store.isViewing(tid, aid),
    });

    const observeBoth = (input: Omit<NotifyPaneInput, "newlyFinishedUnseen">) => {
      const newlyFinishedUnseen = store.observePane({
        terminalId: input.terminalId,
        sessionRef: input.sessionRef,
        status: input.status,
        paseoAgentId: input.paseoAgentId,
        plain: input.plain,
        agentKind: input.agentKind,
        stateChangeSeq: input.stateChangeSeq,
        observedAt: input.observedAt ?? undefined,
      });
      return notifier.observePane({ ...input, newlyFinishedUnseen });
    };

    // Local pane baseline + local viewer lease
    expect(observeBoth(baseInput({ terminalId: "hc:t-local", paseoAgentId: "pa-1", status: "working", stateChangeSeq: 1 }))).toBe(false);
    store.setViewing({ agentId: "pa-1", terminalId: "hc:t-local", viewing: true });

    // working -> blocked while viewing: suppressed
    expect(observeBoth(baseInput({ terminalId: "hc:t-local", paseoAgentId: "pa-1", status: "blocked", stateChangeSeq: 2 }))).toBe(false);
    // Release lease and re-observe already-seen blocked state: must NOT retroactively fire
    store.setViewing({ agentId: "pa-1", terminalId: "hc:t-local", viewing: false });
    expect(observeBoth(baseInput({ terminalId: "hc:t-local", paseoAgentId: "pa-1", status: "blocked", stateChangeSeq: 2 }))).toBe(false);

    // Re-acquire lease, go working -> idle (finished): suppressed
    store.setViewing({ agentId: "pa-1", terminalId: "hc:t-local", viewing: true });
    expect(observeBoth(baseInput({ terminalId: "hc:t-local", paseoAgentId: "pa-1", status: "working", stateChangeSeq: 3 }))).toBe(false);
    expect(observeBoth(baseInput({ terminalId: "hc:t-local", paseoAgentId: "pa-1", status: "idle", stateChangeSeq: 4 }))).toBe(false);
    store.setViewing({ agentId: "pa-1", terminalId: "hc:t-local", viewing: false });
    expect(observeBoth(baseInput({ terminalId: "hc:t-local", paseoAgentId: "pa-1", status: "idle", stateChangeSeq: 4 }))).toBe(false);

    // Cross-host viewer lease on remote pane
    expect(
      observeBoth(
        baseInput({
          terminalId: "hc:remote/t1",
          paneId: "hc:remote/p1",
          paseoAgentId: null,
          status: "working",
          stateChangeSeq: 1,
        }),
      ),
    ).toBe(false);
    store.setViewing({ terminalId: "hc:remote/t1", viewerId: "xh:v1", seq: 1, viewing: true });

    // Both blocked and finished transitions suppressed under cross-host lease
    expect(
      observeBoth(
        baseInput({
          terminalId: "hc:remote/t1",
          paneId: "hc:remote/p1",
          paseoAgentId: null,
          status: "blocked",
          stateChangeSeq: 2,
        }),
      ),
    ).toBe(false);
    // Release cross-host lease: staying blocked must NOT retroactively fire
    store.setViewing({ terminalId: "hc:remote/t1", viewerId: "xh:v1", seq: 2, viewing: false });
    expect(
      observeBoth(
        baseInput({
          terminalId: "hc:remote/t1",
          paneId: "hc:remote/p1",
          paseoAgentId: null,
          status: "blocked",
          stateChangeSeq: 2,
        }),
      ),
    ).toBe(false);

    // Cross-host lease also suppresses direct finished transition passed into notifier
    store.setViewing({ terminalId: "hc:remote/t1", viewerId: "xh:v1", seq: 3, viewing: true });
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "hc:remote/t1",
          paneId: "hc:remote/p1",
          paseoAgentId: null,
          status: "done",
          newlyFinishedUnseen: true,
          stateChangeSeq: 3,
        }),
      ),
    ).toBe(false);
    expect(sent).toHaveLength(0);

    // After releasing lease, a fresh working -> blocked transition DOES notify
    store.setViewing({ terminalId: "hc:remote/t1", viewerId: "xh:v1", seq: 4, viewing: false });
    clock += 1_000;
    expect(
      observeBoth(
        baseInput({
          terminalId: "hc:remote/t1",
          paneId: "hc:remote/p1",
          paseoAgentId: null,
          status: "working",
          stateChangeSeq: 4,
        }),
      ),
    ).toBe(false);
    expect(
      observeBoth(
        baseInput({
          terminalId: "hc:remote/t1",
          paneId: "hc:remote/p1",
          paseoAgentId: null,
          status: "blocked",
          stateChangeSeq: 5,
        }),
      ),
    ).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.key).toBe("mux:blocked:hc:remote/t1");
  });

  it("suppresses when notificationsEnabled is false and does not retroactively fire when re-enabled", () => {
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });

    expect(notifier.observePane(baseInput({ status: "working", notificationsEnabled: false, stateChangeSeq: 1 }))).toBe(false);
    // Entered blocked while disabled
    expect(notifier.observePane(baseInput({ status: "blocked", notificationsEnabled: false, stateChangeSeq: 2 }))).toBe(false);
    // Re-enabled while still blocked: no retroactive notification
    expect(notifier.observePane(baseInput({ status: "blocked", notificationsEnabled: true, stateChangeSeq: 2 }))).toBe(false);
    // Entered finished while disabled
    expect(notifier.observePane(baseInput({ status: "working", notificationsEnabled: false, stateChangeSeq: 3 }))).toBe(false);
    expect(
      notifier.observePane(
        baseInput({ status: "done", newlyFinishedUnseen: true, notificationsEnabled: false, stateChangeSeq: 4 }),
      ),
    ).toBe(false);
    // Re-enabled while still done: no retroactive notification
    expect(
      notifier.observePane(
        baseInput({ status: "done", newlyFinishedUnseen: false, notificationsEnabled: true, stateChangeSeq: 4 }),
      ),
    ).toBe(false);
    expect(sent).toHaveLength(0);

    // Subsequent transition while enabled fires normally
    expect(notifier.observePane(baseInput({ status: "blocked", notificationsEnabled: true, stateChangeSeq: 5 }))).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("ignores out-of-order stateChangeSeq snapshots so they never roll back baseline or double-fire", () => {
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });

    expect(notifier.observePane(baseInput({ status: "working", stateChangeSeq: 1, observedAt: 100 }))).toBe(false);
    expect(notifier.observePane(baseInput({ status: "blocked", stateChangeSeq: 2, observedAt: 200 }))).toBe(true);

    // Late stale sample from an older overview listing
    expect(notifier.observePane(baseInput({ status: "working", stateChangeSeq: 1, observedAt: 150 }))).toBe(false);
    // Re-observing current blocked state must NOT double-fire
    expect(notifier.observePane(baseInput({ status: "blocked", stateChangeSeq: 2, observedAt: 250 }))).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("resets baseline on session or agentKind switch without stale transition, while supporting lazy ref adoption", () => {
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });

    // Session switch to a new session already in blocked -> no stale notification
    expect(notifier.observePane(baseInput({ sessionRef: { kind: "id", value: "s1" }, status: "working" }))).toBe(false);
    expect(notifier.observePane(baseInput({ sessionRef: { kind: "id", value: "s2" }, status: "blocked" }))).toBe(false);
    expect(sent).toHaveLength(0);

    // Agent kind switch -> resets baseline without firing
    expect(notifier.observePane(baseInput({ terminalId: "hc:t-kind", sessionRef: null, agentKind: "claude", status: "working" }))).toBe(false);
    expect(notifier.observePane(baseInput({ terminalId: "hc:t-kind", sessionRef: null, agentKind: "codex", status: "blocked" }))).toBe(false);
    expect(sent).toHaveLength(0);

    // Lazy ref adoption (null -> ref) preserves baseline and detects working -> blocked
    expect(notifier.observePane(baseInput({ terminalId: "hc:t-lazy", sessionRef: null, agentKind: "claude", status: "working" }))).toBe(false);
    expect(
      notifier.observePane(
        baseInput({
          terminalId: "hc:t-lazy",
          sessionRef: { kind: "id", value: "adopted-1" },
          agentKind: "claude",
          status: "blocked",
        }),
      ),
    ).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.key).toBe("mux:blocked:hc:t-lazy");
  });

  it("prunes gone panes only on healthy backends and reachable remote groups", () => {
    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });

    // Seed local tmux pane + remote hc pane in blocked state
    notifier.observePane(baseInput({ terminalId: "tmux:%1", status: "working" }));
    notifier.observePane(baseInput({ terminalId: "hc:remote/t1", status: "working" }));
    notifier.observePane(baseInput({ terminalId: "hc:local-1", status: "working" }));

    // Unhealthy tmux backend + unreachable remote host group: baselines must survive
    notifier.prune(
      [{ terminalId: "hc:local-1", sessionRef: { kind: "id", value: "sess-1" } }],
      new Set(["herdr-core"]),
    );

    // Both preserved panes still remember `working`, so transitioning to `blocked` fires!
    expect(notifier.observePane(baseInput({ terminalId: "tmux:%1", status: "blocked" }))).toBe(true);
    expect(notifier.observePane(baseInput({ terminalId: "hc:remote/t1", status: "blocked" }))).toBe(true);
    expect(sent).toHaveLength(2);

    // Now prune gone local herdr-core pane on healthy backend
    notifier.prune([], new Set(["herdr-core"]));
    // Reappearing as blocked is treated as first sight (startup suppressed)
    expect(notifier.observePane(baseInput({ terminalId: "hc:local-1", status: "blocked" }))).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("hashes long terminalIds into deterministic keys <= 128 chars and clips oversized title/body", () => {
    const prefix = `rex:${"host".repeat(25)}/block:`;
    const longIdA = `${prefix}${"a".repeat(60)}1`;
    const longIdB = `${prefix}${"a".repeat(60)}2`;
    expect(longIdA.length).toBeGreaterThan(MAX_NOTIFICATION_KEY_LENGTH);

    const keyA1 = buildNotificationKey("blocked", longIdA);
    const keyA2 = buildNotificationKey("blocked", longIdA);
    const keyB = buildNotificationKey("blocked", longIdB);

    expect(keyA1).toBe(keyA2);
    expect(keyA1).not.toBe(keyB);
    expect(keyA1.length).toBeGreaterThan(0);
    expect(keyA1.length).toBeLessThanOrEqual(MAX_NOTIFICATION_KEY_LENGTH);
    expect(keyB.length).toBeLessThanOrEqual(MAX_NOTIFICATION_KEY_LENGTH);

    const { sent, send } = makeSender();
    const notifier = createMuxNotifier({ send });
    const hugeTitle = "X".repeat(300);
    const hugeCwd = `/tmp/${"folder-".repeat(120)}`;
    notifier.observePane(baseInput({ terminalId: longIdA, status: "working", title: hugeTitle, cwd: hugeCwd }));
    expect(notifier.observePane(baseInput({ terminalId: longIdA, status: "blocked", title: hugeTitle, cwd: hugeCwd }))).toBe(true);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.key).toBe(keyA1);
    expect(sent[0]!.title.length).toBeLessThanOrEqual(MAX_NOTIFICATION_TITLE_LENGTH);
    expect(sent[0]!.title.endsWith(" needs approval")).toBe(true);
    expect(sent[0]!.body.length).toBeLessThanOrEqual(MAX_NOTIFICATION_BODY_LENGTH);
  });

  it("handles absent send() and swallows async rejections and sync throws safely", async () => {
    // Older host without server.notifications: advances baseline without throwing
    const noSend = createMuxNotifier({});
    expect(noSend.observePane(baseInput({ status: "working" }))).toBe(false);
    expect(noSend.observePane(baseInput({ status: "blocked" }))).toBe(false);

    // Async rejection swallowed cleanly
    const rejectedSend = vi.fn(async () => {
      throw new Error("notification bridge unavailable");
    });
    const rejectingNotifier = createMuxNotifier({ send: rejectedSend });
    expect(rejectingNotifier.observePane(baseInput({ status: "working" }))).toBe(false);
    expect(rejectingNotifier.observePane(baseInput({ status: "blocked" }))).toBe(true);
    expect(rejectedSend).toHaveBeenCalledTimes(1);
    await Promise.resolve();

    // Synchronous throw swallowed cleanly
    const throwingSend = vi.fn(() => {
      throw new Error("sync boom");
    });
    const throwingNotifier = createMuxNotifier({ send: throwingSend as never });
    expect(throwingNotifier.observePane(baseInput({ status: "working" }))).toBe(false);
    expect(throwingNotifier.observePane(baseInput({ status: "blocked" }))).toBe(false);
    expect(throwingSend).toHaveBeenCalledTimes(1);
  });
});

describe("registerManagementRpcs notification integration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("wires mux.overview, statePoll, settings, and mux.pane.seen cross-host leases to Paseo notifications", async () => {
    vi.useFakeTimers();
    let clock = 100_000;
    let notificationsEnabled = true;

    let localStatus: "working" | "blocked" | "idle" = "working";
    let localSeq = 1;
    let localCompletionSeq = 0;

    let remoteStatus: "working" | "blocked" | "idle" = "working";
    let remoteSeq = 1;
    const remoteCompletionSeq = 0;

    const currentAgents = () => [
      {
        terminal_id: "hc:t-local",
        pane_id: "hc:p-local",
        workspace_id: "hc:ws:1",
        tab_id: "hc:tab:1:1",
        name: "local-dev",
        agent: "claude",
        title: "Build notifications",
        agent_status: localStatus,
        agent_session: { source: "claude", agent: "claude", kind: "id" as const, value: "s-local" },
        focused: true,
        state_change_seq: localSeq,
        completion_seq: localCompletionSeq,
        cwd: "/Users/yue/Repo/paseo-mux",
        revision: localSeq,
      },
      {
        terminal_id: "hc:remote/t2",
        pane_id: "hc:remote/p2",
        workspace_id: "hc:remote/ws:1",
        tab_id: "hc:remote/tab:1:1",
        name: "remote-dev",
        agent: "codex",
        title: "Remote job",
        agent_status: remoteStatus,
        agent_session: { source: "codex", agent: "codex", kind: "id" as const, value: "s-remote" },
        focused: false,
        state_change_seq: remoteSeq,
        completion_seq: remoteCompletionSeq,
        cwd: "/srv/worker",
        revision: remoteSeq,
      },
    ];

    const currentPanes = () =>
      currentAgents().map((a) => ({
        pane_id: a.pane_id,
        terminal_id: a.terminal_id,
        workspace_id: a.workspace_id,
        tab_id: a.tab_id,
        focused: a.focused,
        cwd: a.cwd,
        agent: a.agent,
        title: a.title,
        agent_status: a.agent_status,
        agent_session: a.agent_session,
        revision: a.revision,
      }));

    const hcClient: PaneBackendClient = {
      ping: async () => ({ type: "pong", version: "0.2.0", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      request: mockBackendRequest(async (method: string) => {
        if (method === "workspace.list") {
          return {
            type: "workspace_list",
            workspaces: [
              { workspace_id: "hc:ws:1", number: 1, label: "local", focused: true, agent_status: localStatus },
              { workspace_id: "hc:remote/ws:1", number: 2, label: "remote", focused: false, agent_status: remoteStatus },
            ],
          };
        }
        if (method === "tab.list") {
          return {
            type: "tab_list",
            tabs: [
              { tab_id: "hc:tab:1:1", workspace_id: "hc:ws:1", number: 1, label: "t1", focused: true, agent_status: localStatus },
              { tab_id: "hc:remote/tab:1:1", workspace_id: "hc:remote/ws:1", number: 1, label: "t2", focused: false, agent_status: remoteStatus },
            ],
          };
        }
        if (method === "pane.list") return { type: "pane_list", panes: currentPanes() };
        if (method === "agent.list") return { type: "agent_list", agents: currentAgents() };
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "hc:p-local", foreground_processes: [] } };
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:p-local", text: "" } };
        throw new Error(`unexpected method ${method}`);
      }),
    };

    const paseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "pa-local",
                provider: "mux-claude",
                archivedAt: null,
                title: "Local chat",
                cwd: "/Users/yue/Repo/paseo-mux",
                status: "idle",
                updatedAt: "2026-10-13T10:00:00Z",
                lastUserMessageAt: null,
                persistence: {
                  provider: "mux-claude",
                  sessionId: "x",
                  metadata: {
                    pluginProviderPersistence: persistenceOf({
                      harness: "claude",
                      terminalId: "hc:t-local",
                      agentName: null,
                      sessionRef: { kind: "id", value: "s-local" },
                      cwd: "/Users/yue/Repo/paseo-mux",
                      submittedMessages: {},
                    }),
                  },
                },
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        }),
      },
    };

    const sent: PluginNotificationSendInput[] = [];
    const notifications: PluginNotifications = {
      send: vi.fn(async (input) => {
        sent.push(input);
        return { status: "sent" as const, notificationId: `id-${sent.length}` };
      }),
    };

    type Handler = (input: unknown, ctx: unknown) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: Handler) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({
          piEnabled: true,
          backendMode: "herdr-core",
          notificationsEnabled,
        }),
        herdrCoreClient: hcClient,
        harnesses,
        notifications,
        statePollMs: 5_000,
        now: () => clock,
        companionStatus: async () => ({ state: "current", path: "/fake" }),
        paseoUsageGuard: async () => ({ configPath: "/fake/config.json", usageEnabled: false, safe: true, warning: null }),
      },
    );

    try {
      const call = (rpc: { name: string }, input: unknown) => handlers.get(rpc.name)!(input, { paseo });

      // 1. Initial overview establishes baseline & starts statePoll: 0 notifications
      await call(muxOverviewRpc, {});
      expect(sent).toHaveLength(0);

      // 2. Local bound pane transitions working -> blocked during statePoll
      localStatus = "blocked";
      localSeq = 2;
      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        key: "mux:blocked:hc:t-local",
        title: "Build notifications needs approval",
        open: { type: "agent", agentId: "pa-local" },
        data: { kind: "blocked", terminalId: "hc:t-local", agentId: "pa-local", paneId: "hc:p-local" },
      });

      // 3. Local bound pane finishes turn (blocked -> working -> idle with completion_seq bump)
      localStatus = "working";
      localSeq = 3;
      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      localStatus = "idle";
      localSeq = 4;
      localCompletionSeq = 1;
      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        key: "mux:finished:hc:t-local",
        title: "Build notifications finished",
        open: { type: "agent", agentId: "pa-local" },
        data: { kind: "finished", terminalId: "hc:t-local", agentId: "pa-local", paneId: "hc:p-local" },
      });

      // 4. Remote pane acquires cross-host viewer lease via mux.pane.seen
      await call(muxPaneSeenRpc, {
        terminalId: "hc:remote/t2",
        viewerId: "xh:v1",
        seq: 1,
        viewing: true,
      });

      // Remote pane becomes blocked while viewed: suppressed
      remoteStatus = "blocked";
      remoteSeq = 2;
      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toHaveLength(2);

      // Release cross-host lease: re-polling blocked does NOT retroactively fire
      await call(muxPaneSeenRpc, {
        terminalId: "hc:remote/t2",
        viewerId: "xh:v1",
        seq: 2,
        viewing: false,
      });
      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toHaveLength(2);

      // Fresh remote transition working -> blocked after lease release DOES fire with overview screen target
      remoteStatus = "working";
      remoteSeq = 3;
      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      remoteStatus = "blocked";
      remoteSeq = 4;
      clock += 5_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toHaveLength(3);
      expect(sent[2]).toMatchObject({
        key: "mux:blocked:hc:remote/t2",
        title: "Remote job needs approval",
        open: {
          type: "screen",
          screenId: OVERVIEW_SCREEN_ID,
          params: { filter: "blocked", focus: "hc:remote/t2" },
        },
        data: { kind: "blocked", terminalId: "hc:remote/t2", paneId: "hc:remote/p2" },
      });

      // 5. Disable notifications via setting: suppresses transitions, and re-enabling does not retroactively notify
      notificationsEnabled = false;
      localStatus = "blocked";
      localSeq = 5;
      clock += 5_000;
      await call(muxOverviewRpc, {});
      expect(sent).toHaveLength(3);

      notificationsEnabled = true;
      clock += 5_000;
      await call(muxOverviewRpc, {});
      expect(sent).toHaveLength(3);
    } finally {
      stop();
    }
  });
});
