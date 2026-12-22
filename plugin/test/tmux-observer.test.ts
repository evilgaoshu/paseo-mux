import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import type { AgentInfo, PaneInfo } from "../server/backend/protocol.js";
import { createPollObserver, type PollObserverSnapshot } from "../server/backend/poll-observer.js";
import { TmuxStateTracker } from "../server/tmux/detect.js";

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    pane_id: "tmux:%1",
    terminal_id: "tmux:%1",
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    number: 1,
    cwd: "/repo",
    foreground_cwd: "/repo",
    restore_error: null,
    label: "claude",
    agent: "claude",
    title: "claude",
    terminal_title: "claude",
    terminal_title_stripped: "claude",
    display_agent: "claude",
    agent_status: "idle",
    state_labels: {},
    tokens: {},
    agent_session: null,
    scroll: null,
    revision: 1,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    name: "claude-1",
    agent: "claude",
    title: "claude",
    terminal_title: "claude",
    terminal_title_stripped: "claude",
    display_agent: "claude",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    pane_id: "tmux:%1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/repo",
    foreground_cwd: "/repo",
    revision: 1,
    ...overrides,
  };
}

describe("createPollObserver", () => {
  it("emits observer.connected, agent_detected, status_changed, pane.updated, and stops cleanly on close", async () => {
    const snapshots: PollObserverSnapshot[] = [
      // Tick 1: initial idle claude pane without sessionRef
      { panes: [makePane()], agents: [makeAgent()] },
      // Tick 2: transitions to working and acquires lazy sessionRef
      {
        panes: [
          makePane({
            agent_status: "working",
            agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: "sess-1" },
            revision: 2,
          }),
        ],
        agents: [
          makeAgent({
            agent_status: "working",
            agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: "sess-1" },
            state_change_seq: 2,
            revision: 2,
          }),
        ],
      },
      // Tick 3: agent exits back to shell
      { panes: [makePane({ agent: null, display_agent: null, agent_status: "unknown", revision: 3 })], agents: [] },
    ];

    let index = 0;
    const sub = createPollObserver(
      {
        snapshotState: async () => snapshots[Math.min(index++, snapshots.length - 1)]!,
      },
      {
        pollMs: 15,
        subscriptions: [
          { type: "pane.agent_detected" },
          { type: "pane.agent_status_changed", pane_id: "tmux:%1" },
          { type: "pane.updated" },
        ],
      },
    );

    const received: SubscriptionEventEnvelope[] = [];
    for await (const event of sub) {
      received.push(event);
      if (received.length >= 6) {
        sub.close();
        break;
      }
    }

    expect(received[0]).toEqual({ event: "observer.connected", data: undefined });
    expect(received[1]).toMatchObject({
      event: "pane.agent_detected",
      data: { pane_id: "tmux:%1", agent: "claude", released: false },
    });
    expect(received[2]).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "tmux:%1", agent_status: "working" },
    });
    expect(received[3]).toMatchObject({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "tmux:%1", agent_session: { value: "sess-1" } } },
    });
    expect(received[4]).toMatchObject({
      event: "pane.agent_detected",
      data: { pane_id: "tmux:%1", agent: null, released: true },
    });
    expect(received[5]).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "tmux:%1", agent_status: "unknown" },
    });
  });

  it("emits status_changed when the status counters moved between polls although the status is the same", async () => {
    // A live inspection between two polls saw working -> idle; both polls only see idle, with the counters advanced.
    const snapshots: PollObserverSnapshot[] = [
      { panes: [makePane()], agents: [makeAgent()] },
      { panes: [makePane()], agents: [makeAgent({ state_change_seq: 3, completion_seq: 3 })] },
    ];
    let index = 0;
    const sub = createPollObserver(
      { snapshotState: async () => snapshots[Math.min(index++, snapshots.length - 1)]! },
      { pollMs: 15, subscriptions: [{ type: "pane.agent_status_changed", pane_id: "tmux:%1" }] },
    );
    const received: SubscriptionEventEnvelope[] = [];
    for await (const event of sub) {
      received.push(event);
      if (received.length >= 2) {
        sub.close();
        break;
      }
    }
    expect(received.map((e) => e.event)).toEqual(["observer.connected", "pane.agent_status_changed"]);
    expect(received[1]).toMatchObject({ data: { pane_id: "tmux:%1", agent_status: "idle" } });
  });

  it("emits observer.disconnected on transient snapshot failure and reconnects cleanly", async () => {
    let tick = 0;
    const controller = new AbortController();
    const sub = createPollObserver(
      {
        snapshotState: async () => {
          tick++;
          if (tick === 2) throw new Error("tmux hiccup");
          return { panes: [makePane()], agents: [makeAgent()] };
        },
      },
      { pollMs: 15, signal: controller.signal },
    );

    const events: string[] = [];
    for await (const ev of sub) {
      events.push(ev.event);
      if (events.filter((e) => e === "observer.connected").length >= 2) {
        controller.abort();
        break;
      }
    }

    expect(events).toContain("observer.connected");
    expect(events).toContain("observer.disconnected");
    expect(events.filter((e) => e === "observer.connected")).toHaveLength(2);
  });

  it("emits pane.updated (without faking working) when an idle tmux pane opens, closes, or fast-reopens a passive panel (#534)", async () => {
    const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
    const idleScreen = await readFile(path.join(fixturesDir, "claude/panel-composer-80x24.screen.txt"), "utf8");
    const configOpen = await readFile(path.join(fixturesDir, "claude/slash-config-idle-80x24.screen.txt"), "utf8");
    const configSearch = await readFile(path.join(fixturesDir, "claude/slash-config-idle-search-80x24.screen.txt"), "utf8");

    const tracker = new TmuxStateTracker();
    const screens = [
      idleScreen, // poll 1: initial idle (panelOpen: false)
      idleScreen, // poll 2: steady idle -> no event
      configOpen, // poll 3: open /config while idle -> pane.updated (status stays idle)
      configSearch, // poll 4: type in /config search -> panel stays open, no event
      configSearch, // poll 5: steady /config search -> no event
      idleScreen, // poll 6: close /config back to idle -> pane.updated (status stays idle)
      configOpen, // poll 7: reopen /config -> pane.updated
      configOpen, // poll 8 (after simulated live pane.read saw close + reopen before poll): pane.updated
    ];

    let pollCount = 0;
    const controller = new AbortController();
    const sub = createPollObserver(
      {
        snapshotState: async (): Promise<PollObserverSnapshot> => {
          const idx = pollCount++;
          if (idx >= screens.length) {
            controller.abort();
            return { panes: [], agents: [] };
          }
          if (idx === 7) {
            // Simulate Close panel's live visible `pane.read` observing idle-after-close, followed by
            // `/config` reopening with identical bytes before the next observer poll fires (#532).
            tracker.observeVisiblePanel("tmux:%1", idleScreen);
          }
          const screen = screens[idx]!;
          const { state } = tracker.observe("tmux:%1", "claude", screen);
          expect(state.status).toBe("idle");
          expect(state.stateChangeSeq).toBe(1);
          expect(state.completionSeq).toBeNull();
          return {
            panes: [makePane({ agent_status: state.status, revision: state.revision })],
            agents: [
              makeAgent({
                agent_status: state.status,
                state_change_seq: state.stateChangeSeq,
                completion_seq: state.completionSeq,
                revision: state.revision,
              }),
            ],
            paneOverlayTokens: new Map([["tmux:%1", `${state.panelOpen ? "1" : "0"}:${state.panelChangeSeq}`]]),
          };
        },
      },
      {
        pollMs: 10,
        signal: controller.signal,
        subscriptions: [
          { type: "pane.agent_detected" },
          { type: "pane.agent_status_changed", pane_id: "tmux:%1" },
          { type: "pane.updated" },
        ],
      },
    );

    const received: Array<{ poll: number; event: string }> = [];
    for await (const ev of sub) {
      received.push({ poll: pollCount, event: ev.event });
    }

    expect(received).toEqual([
      { poll: 1, event: "observer.connected" },
      { poll: 1, event: "pane.agent_detected" },
      { poll: 3, event: "pane.updated" },
      { poll: 6, event: "pane.updated" },
      { poll: 7, event: "pane.updated" },
      { poll: 8, event: "pane.updated" },
    ]);
  });
});
