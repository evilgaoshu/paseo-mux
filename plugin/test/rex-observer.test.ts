import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import type { AgentInfo, PaneInfo } from "../server/backend/protocol.js";
import { createRexObserver, isRelevantRexEvent, type RexChildProcess } from "../server/rex/observer.js";

class FakeRexChild extends EventEmitter implements RexChildProcess {
  readonly stdout = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    this.stdout.end();
    return true;
  }
}

function makePane(status: PaneInfo["agent_status"], title = "Claude"): { pane: PaneInfo; agent: AgentInfo } {
  const pane: PaneInfo = {
    pane_id: "rex:block:b-1",
    terminal_id: "rex:block:b-1",
    workspace_id: "rex:session:s-1",
    tab_id: "rex:window:w-1",
    focused: true,
    number: 1,
    cwd: "/repo",
    foreground_cwd: "/repo",
    restore_error: null,
    label: title,
    agent: "claude",
    title,
    terminal_title: title,
    terminal_title_stripped: title,
    display_agent: "claude",
    agent_status: status,
    state_labels: {},
    tokens: {},
    agent_session: null,
    scroll: null,
    revision: 1,
  };
  const agent: AgentInfo = {
    terminal_id: pane.terminal_id,
    name: null,
    agent: "claude",
    title,
    terminal_title: title,
    terminal_title_stripped: title,
    display_agent: "claude",
    agent_status: status,
    screen_detection_skipped: true,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: pane.workspace_id,
    tab_id: pane.tab_id,
    pane_id: pane.pane_id,
    focused: true,
    launch_pending: false,
    interactive_ready: status === "idle" || status === "done",
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/repo",
    foreground_cwd: "/repo",
    revision: 1,
  };
  return { pane, agent };
}

describe("RexObserver (push NDJSON stream)", () => {
  it("recognizes relevant Rex event envelopes and ignores self-probe client join/connect churn", () => {
    expect(isRelevantRexEvent({ type: "block_event", block_id: "block:b-1", name: "program_status_changed" })).toBe(true);
    expect(isRelevantRexEvent({ type: "session_created", session_id: "session:s-1" })).toBe(true);
    expect(
      isRelevantRexEvent({ type: "session_event", payload: { session_id: "session:s-1", event: { type: "block_created" } } }),
    ).toBe(true);
    expect(
      isRelevantRexEvent({ type: "session_event", payload: { session_id: "session:s-1", event: { type: "client_connected" } } }),
    ).toBe(false);
    expect(
      isRelevantRexEvent({ type: "session_event", payload: { session_id: "session:s-1", event: { type: "client_disconnected" } } }),
    ).toBe(false);
    expect(
      isRelevantRexEvent({ type: "session_event", payload: { session_id: "session:s-1", event: { type: "block_owner_changed" } } }),
    ).toBe(false);
    expect(isRelevantRexEvent({ type: "client_joined" })).toBe(false);
    expect(isRelevantRexEvent({ type: "client_left" })).toBe(false);
    expect(isRelevantRexEvent({ type: "heartbeat" })).toBe(false);
    expect(isRelevantRexEvent(null)).toBe(false);
  });

  it("spawns rex events with --autostart=false + REX_AUTOSTART=0, emits status/update diffs, reconnects on exit, and kills child on close()", async () => {
    const children: FakeRexChild[] = [];
    const spawnCalls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    let current = makePane("idle");

    const sub = createRexObserver({
      debounceMs: 0,
      reconnectBaseMs: 15,
      reconnectMaxMs: 30,
      subscriptions: [
        { type: "pane.agent_status_changed", pane_id: "rex:block:b-1" },
        { type: "pane.updated" },
        { type: "pane.agent_detected" },
      ],
      snapshot: async () => ({ panes: [current.pane], agents: [current.agent] }),
      spawnRex: (args, opts) => {
        spawnCalls.push({ args: [...args], env: opts.env });
        const child = new FakeRexChild();
        children.push(child);
        return child;
      },
    });

    const iter = sub[Symbol.asyncIterator]();
    const ev1 = await iter.next();
    expect(ev1.value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawnCalls[0]?.args).toEqual(["--autostart=false", "events", "--all", "--json"]);
    expect(spawnCalls[0]?.env.REX_AUTOSTART).toBe("0");

    // Push a status change event -> reconciles snapshot and emits status_changed + pane.updated
    current = makePane("working", "Claude working");
    children[0]!.stdout.write(
      JSON.stringify({
        type: "block_event",
        session_id: "session:s-1",
        block_id: "block:b-1",
        creator_name: "com.superlogical.terminal",
        name: "program_status_changed",
      }) + "\n",
    );

    const received: SubscriptionEventEnvelope[] = [];
    received.push((await iter.next()).value!);
    received.push((await iter.next()).value!);
    expect(received[0]).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "rex:block:b-1", agent_status: "working", agent: "claude" },
    });
    expect(received[1]).toMatchObject({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "rex:block:b-1", agent_status: "working" } },
    });

    // Child exits -> emits observer.disconnected, then reconnects with observer.connected + observer.resync
    children[0]!.emit("exit", 4, null);
    const disconn = await iter.next();
    expect(disconn.value?.event).toBe("observer.disconnected");

    const reconn = await iter.next();
    expect(reconn.value).toEqual({ event: "observer.connected", data: undefined });
    const resync = await iter.next();
    expect(resync.value).toEqual({ event: "observer.resync", data: undefined });

    sub.close();
    expect(children[1]?.killed).toBe(true);
  });

  it("passes -S <server> when observing a remote Rex host", async () => {
    const spawnCalls: string[][] = [];
    const children: FakeRexChild[] = [];
    const sub = createRexObserver({
      server: "yue@100.112.26.64",
      debounceMs: 0,
      subscriptions: [{ type: "pane.updated", pane_id: "rex:yue@100.112.26.64/block:b-1" }],
      snapshot: async () => ({ panes: [], agents: [] }),
      spawnRex: (args) => {
        spawnCalls.push([...args]);
        const child = new FakeRexChild();
        children.push(child);
        return child;
      },
    });
    const iter = sub[Symbol.asyncIterator]();
    const ev = await iter.next();
    expect(ev.value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawnCalls[0]).toEqual(["--autostart=false", "-S", "yue@100.112.26.64", "events", "--all", "--json"]);
    sub.close();
    expect(children[0]?.killed).toBe(true);
  });
});
