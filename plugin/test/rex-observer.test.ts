import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("ignores child stderr so writing >128 KiB to stderr never deadlocks the default Rex observer child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-observer-stderr-"));
    try {
      const fakeRex = join(dir, "fake-rex");
      // Emit 160 KiB to stderr (well above Linux's 64 KiB pipe capacity), then write one valid NDJSON event on stdout.
      // With stderr="pipe" and no consumer, this child blocks forever on stderr and never reaches stdout.
      writeFileSync(
        fakeRex,
        `#!${process.execPath}
const chunk = "E".repeat(16384);
for (let i = 0; i < 10; i++) process.stderr.write(chunk);
process.stdout.write(JSON.stringify({ type: "block_event", block_id: "block:b-1", name: "program_status_changed" }) + "\\n");
setInterval(() => {}, 1000);
`,
        { mode: 0o755 },
      );
      chmodSync(fakeRex, 0o755);

      let current = makePane("idle");
      let snapCalls = 0;
      const sub = createRexObserver({
        rexBin: fakeRex,
        debounceMs: 0,
        subscriptions: [{ type: "pane.agent_status_changed", pane_id: "rex:block:b-1" }],
        snapshot: async () => {
          snapCalls += 1;
          if (snapCalls >= 2) current = makePane("working", "Claude working");
          return { panes: [current.pane], agents: [current.agent] };
        },
      });

      const iter = sub[Symbol.asyncIterator]();
      try {
        const ev1 = await iter.next();
        expect(ev1.value).toEqual({ event: "observer.connected", data: undefined });

        const ev2 = await iter.next();
        expect(ev2.value).toMatchObject({
          event: "pane.agent_status_changed",
          data: { pane_id: "rex:block:b-1", agent_status: "working" },
        });
      } finally {
        sub.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("disconnects and reconnects when an NDJSON line exceeds maxLineBytes, while allowing multi-line chunks under the per-line limit", async () => {
    const children: FakeRexChild[] = [];
    let current = makePane("idle");

    const sub = createRexObserver({
      debounceMs: 0,
      reconnectBaseMs: 15,
      reconnectMaxMs: 30,
      maxLineBytes: 256,
      subscriptions: [{ type: "pane.agent_status_changed", pane_id: "rex:block:b-1" }],
      snapshot: async () => ({ panes: [current.pane], agents: [current.agent] }),
      spawnRex: () => {
        const child = new FakeRexChild();
        children.push(child);
        return child;
      },
    });

    const iter = sub[Symbol.asyncIterator]();
    try {
      expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

      // A single chunk containing many short lines (>256 bytes total, each <256 bytes) must NOT disconnect.
      current = makePane("working", "Claude working");
      const shortLine = JSON.stringify({ type: "block_event", block_id: "block:b-1", name: "program_status_changed" });
      children[0]!.stdout.write(`${shortLine}\n`.repeat(5));
      expect((await iter.next()).value).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "rex:block:b-1", agent_status: "working" },
      });
      expect(children[0]!.killed).toBe(false);

      // An unbounded single line split across chunks exceeding maxLineBytes must kill child, disconnect, and reconnect.
      children[0]!.stdout.write("x".repeat(150));
      children[0]!.stdout.write("y".repeat(150));

      const disconn = await iter.next();
      expect(disconn.value?.event).toBe("observer.disconnected");
      expect(String((disconn.value?.data as { reason?: string })?.reason ?? "")).toContain("256");
      expect(children[0]!.killed).toBe(true);

      expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });
      expect((await iter.next()).value).toEqual({ event: "observer.resync", data: undefined });
    } finally {
      sub.close();
    }
  });

  it("emits pane.agent_status_changed when state_change_seq or completion_seq advance across same-status snapshots", async () => {
    const children: FakeRexChild[] = [];
    let current = makePane("idle");

    const sub = createRexObserver({
      debounceMs: 0,
      subscriptions: [{ type: "pane.agent_status_changed", pane_id: "rex:block:b-1" }],
      snapshot: async () => ({ panes: [current.pane], agents: [current.agent] }),
      spawnRex: () => {
        const child = new FakeRexChild();
        children.push(child);
        return child;
      },
    });

    const iter = sub[Symbol.asyncIterator]();
    try {
      expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

      // Simulate a fast turn (idle -> working -> idle) between snapshots: status is idle again, but seq/completion advanced.
      const next = makePane("idle");
      next.agent.state_change_seq = 3;
      next.agent.completion_seq = 3;
      current = next;
      children[0]!.stdout.write(
        JSON.stringify({ type: "block_event", block_id: "block:b-1", name: "program_status_changed" }) + "\n",
      );

      expect((await iter.next()).value).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "rex:block:b-1", agent_status: "idle", agent: "claude" },
      });
    } finally {
      sub.close();
    }
  });

  describe("minReconcileIntervalMs (remote hosts)", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const event = JSON.stringify({ type: "block_event", block_id: "block:b-1", name: "program_status_changed" }) + "\n";
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    /** Skips the `pane.updated` that accompanies each status change. */
    async function nextStatus(iter: AsyncIterator<SubscriptionEventEnvelope>): Promise<SubscriptionEventEnvelope> {
      for (;;) {
        const { value, done } = await iter.next();
        if (done) throw new Error("observer ended");
        if (value.event === "pane.agent_status_changed") return value;
      }
    }

    function setup(snapshotDelay?: () => Promise<void>) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let clock = 0;
      let fetches = 0;
      let status: PaneInfo["agent_status"] = "idle";
      const children: FakeRexChild[] = [];
      const sub = createRexObserver({
        server: "box",
        debounceMs: 80,
        minReconcileIntervalMs: 5_000,
        now: () => clock,
        snapshot: async () => {
          fetches++;
          await snapshotDelay?.();
          const current = makePane(status);
          return { panes: [current.pane], agents: [current.agent] };
        },
        spawnRex: () => {
          const child = new FakeRexChild();
          children.push(child);
          return child;
        },
      });
      return {
        sub,
        fetches: () => fetches,
        setStatus(next: PaneInfo["agent_status"]) {
          status = next;
        },
        async push(count = 1) {
          for (let i = 0; i < count; i++) children[0]!.stdout.write(event);
          await settle();
        },
        async advance(ms: number) {
          clock += ms;
          await vi.advanceTimersByTimeAsync(ms);
          await settle();
        },
      };
    }

    it("coalesces an event burst into one live fetch per interval and always reconciles the burst's last event", async () => {
      const h = setup();
      const iter = h.sub[Symbol.asyncIterator]();
      try {
        expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });
        expect(h.fetches()).toBe(1);

        // A burst right after the priming fetch waits out the interval, then fetches once.
        h.setStatus("working");
        await h.push(5);
        await h.advance(4_900);
        expect(h.fetches()).toBe(1);
        await h.advance(100);
        expect(h.fetches()).toBe(2);
        expect(await nextStatus(iter)).toMatchObject({ data: { agent_status: "working" } });

        // More events keep arriving: still one fetch per interval, and the final state is fetched live.
        h.setStatus("done");
        for (let i = 0; i < 4; i++) {
          await h.push(3);
          await h.advance(1_000);
        }
        expect(h.fetches()).toBe(2);
        await h.advance(1_000);
        expect(h.fetches()).toBe(3);
        expect(await nextStatus(iter)).toMatchObject({ data: { agent_status: "done" } });

        // After a quiet spell the next event only waits for the debounce.
        await h.advance(20_000);
        h.setStatus("idle");
        await h.push();
        await h.advance(80);
        expect(h.fetches()).toBe(4);
        expect(await nextStatus(iter)).toMatchObject({ data: { agent_status: "idle" } });
      } finally {
        h.sub.close();
      }
    });

    it("does not refetch back to back when events arrive during a slow fetch", async () => {
      const gate = { release: () => {} };
      const h = setup(() => new Promise<void>((resolve) => { gate.release = resolve; }));
      const iter = h.sub[Symbol.asyncIterator]();
      try {
        const connected = iter.next();
        await h.advance(0);
        gate.release();
        expect((await connected).value).toEqual({ event: "observer.connected", data: undefined });

        await h.advance(10_000);
        await h.push();
        await h.advance(80);
        expect(h.fetches()).toBe(2);
        // The fetch is still running when the next events land.
        await h.push(3);
        await h.advance(500);
        gate.release();
        await h.advance(0);
        expect(h.fetches()).toBe(2);
        // The trailing fetch starts one interval after the previous one started, not right after it finished.
        await h.advance(4_400);
        expect(h.fetches()).toBe(2);
        await h.advance(100);
        expect(h.fetches()).toBe(3);
        gate.release();
      } finally {
        h.sub.close();
      }
    });
  });
});
