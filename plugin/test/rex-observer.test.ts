import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import type { AgentInfo, PaneInfo } from "../server/backend/protocol.js";
import {
  createRexObserver,
  DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS,
  isRelevantRexEvent,
  type RexChildProcess,
} from "../server/rex/observer.js";
import { parseRexEvent } from "../server/rex/parse-events.js";
import { createRexClient } from "../server/rex/client.js";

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
      minReconcileIntervalMs: 0,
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
        minReconcileIntervalMs: 0,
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
      minReconcileIntervalMs: 0,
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
      minReconcileIntervalMs: 0,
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

  describe("parseRexEvent & incremental/targeted/safety-net observer (#154, #193)", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("parses live nested session_event->block_event envelopes, flat envelopes, resync/missed, structural, and ignored events", () => {
      // Live Rex nested process_changed (matches events-stream.json fixture)
      expect(
        parseRexEvent({
          type: "session_event",
          payload: {
            session_id: "session:s-1",
            event: {
              type: "block_event",
              payload: {
                block_id: "block:b-2",
                creator_name: "com.superlogical.terminal",
                name: "process_changed",
                payload: {
                  generation: 2,
                  foreground: { pid: 10005, name: "zsh", argv0: "-zsh", cwd: "/repo" },
                  ancestors: [{ pid: 10006, name: "login" }],
                },
              },
            },
          },
        }),
      ).toMatchObject({
        kind: "block_process_changed",
        sessionId: "session:s-1",
        blockId: "block:b-2",
        generation: 2,
      });

      // Live Rex nested child_exited
      expect(
        parseRexEvent({
          type: "session_event",
          payload: {
            session_id: "session:s-1",
            event: {
              type: "block_event",
              payload: {
                block_id: "block:b-3",
                creator_name: "com.superlogical.terminal",
                name: "child_exited",
                payload: { exit_code: 0 },
              },
            },
          },
        }),
      ).toEqual({
        kind: "block_child_exited",
        sessionId: "session:s-1",
        blockId: "block:b-3",
        exitCode: 0,
      });

      // program_status_changed with inline records vs bare notification
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          name: "program_status_changed",
          payload: { records: [{ state: "working", app: "claude" }] },
        }),
      ).toMatchObject({
        kind: "block_program_status_changed",
        blockId: "block:b-1",
        records: [{ state: "working", app: "claude" }],
      });
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          name: "program_status_changed",
        }),
      ).toMatchObject({
        kind: "block_refresh",
        blockId: "block:b-1",
        scope: "program_status",
      });

      // title_changed and pwd_changed
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          name: "title_changed",
          payload: { title: "Claude: editing" },
        }),
      ).toEqual({
        kind: "block_title_changed",
        sessionId: null,
        blockId: "block:b-1",
        title: "Claude: editing",
      });
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          name: "pwd_changed",
          payload: { pwd: "file://localhost/tmp/work" },
        }),
      ).toEqual({
        kind: "block_pwd_changed",
        sessionId: null,
        blockId: "block:b-1",
        pwd: "/tmp/work",
      });

      // program_resume_changed -> targeted program_resume scope
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          name: "program_resume_changed",
        }),
      ).toMatchObject({
        kind: "block_refresh",
        blockId: "block:b-1",
        scope: "program_resume",
      });

      // Overflow / missed / resync markers
      expect(parseRexEvent({ type: "missed", missed: 12 })).toEqual({ kind: "resync", reason: "missed" });
      expect(parseRexEvent({ type: "events_lost" })).toEqual({ kind: "resync", reason: "events_lost" });
      expect(
        parseRexEvent({ type: "session_event", payload: { session_id: "session:s-1", event: { type: "overflow" } } }),
      ).toEqual({ kind: "resync", reason: "overflow" });

      // Structural events
      expect(
        parseRexEvent({
          type: "session_event",
          payload: { session_id: "session:s-1", event: { type: "block_closed", payload: { block_id: "block:b-4" } } },
        }),
      ).toEqual({ kind: "block_closed", sessionId: "session:s-1", blockId: "block:b-4" });
      expect(
        parseRexEvent({
          type: "session_event",
          payload: {
            session_id: "session:s-1",
            event: {
              type: "block_created",
              payload: { block_id: "block:b-9", window_id: "window:w-1", label: "shell" },
            },
          },
        }),
      ).toEqual({
        kind: "block_created",
        sessionId: "session:s-1",
        windowId: "window:w-1",
        blockId: "block:b-9",
        label: "shell",
        focused: false,
      });

      // Ignored non-terminal block events and cosmetic terminal events
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          creator_name: "com.superlogical.fs",
          name: "process_changed",
          payload: { foreground: { pid: 1, name: "x" } },
        }),
      ).toEqual({ kind: "ignore" });
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          name: "ports_changed",
        }),
      ).toEqual({ kind: "ignore" });
      expect(
        parseRexEvent({
          type: "block_event",
          block_id: "block:b-1",
          name: "bell",
        }),
      ).toEqual({ kind: "ignore" });
    });

    it("enforces default non-zero minReconcileIntervalMs on local observers and triggers full reconcile on missed + periodic safety timer", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let clock = 0;
      let fetches = 0;
      let status: PaneInfo["agent_status"] = "idle";
      const children: FakeRexChild[] = [];
      const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

      const sub = createRexObserver({
        debounceMs: 80,
        safetyReconcileIntervalMs: 30_000,
        now: () => clock,
        snapshot: async () => {
          fetches += 1;
          const cur = makePane(status);
          return { panes: [cur.pane], agents: [cur.agent] };
        },
        spawnRex: () => {
          const child = new FakeRexChild();
          children.push(child);
          return child;
        },
      });

      const iter = sub[Symbol.asyncIterator]();
      try {
        expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });
        expect(fetches).toBe(1);

        // Burst of structural events right after priming must be throttled by DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS (> 0).
        expect(DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS).toBeGreaterThan(0);
        status = "working";
        for (let i = 0; i < 10; i++) {
          children[0]!.stdout.write(
            JSON.stringify({ type: "session_event", payload: { session_id: "session:s-1", event: { type: "session_view_changed" } } }) + "\n",
          );
        }
        await settle();
        clock += DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS - 100;
        await vi.advanceTimersByTimeAsync(DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS - 100);
        await settle();
        expect(fetches).toBe(1);

        clock += 100;
        await vi.advanceTimersByTimeAsync(100);
        await settle();
        expect(fetches).toBe(2);
        // Drain emitted status + pane.updated
        const evStatus = await iter.next();
        expect(evStatus.value?.event).toBe("pane.agent_status_changed");
        const evUpdated = await iter.next();
        expect(evUpdated.value?.event).toBe("pane.updated");

        // `missed` / overflow event triggers full reconcile + emits observer.resync.
        clock += 5_000;
        await vi.advanceTimersByTimeAsync(5_000);
        await settle();
        status = "done";
        children[0]!.stdout.write(JSON.stringify({ type: "missed", missed: 4 }) + "\n");
        await settle();
        clock += 80;
        await vi.advanceTimersByTimeAsync(80);
        await settle();
        expect(fetches).toBe(3);

        const resyncEvents: string[] = [];
        resyncEvents.push((await iter.next()).value!.event);
        resyncEvents.push((await iter.next()).value!.event);
        resyncEvents.push((await iter.next()).value!.event);
        expect(resyncEvents).toContain("pane.agent_status_changed");
        expect(resyncEvents).toContain("observer.resync");

        // Quiet period with no events: periodic safety reconcile triggers after 30s and catches silent drift.
        status = "idle";
        clock += 29_900;
        await vi.advanceTimersByTimeAsync(29_900);
        await settle();
        expect(fetches).toBe(3);

        clock += 180;
        await vi.advanceTimersByTimeAsync(180);
        await settle();
        expect(fetches).toBe(4);
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_status_changed",
          data: { agent_status: "idle" },
        });
      } finally {
        sub.close();
      }
    });

    it("RexClient: incrementally patches process_changed, program_status, title, pwd, child_exited, and block_closed with ZERO rex CLI subprocesses", async () => {
      const N = 10;
      const calls: string[][] = [];
      const children: FakeRexChild[] = [];
      const argvByPid = new Map<number, string[]>([
        [2001, ["codex", "resume", "sess-codex-99"]],
      ]);
      const ttyByPid = new Map<number, string>([[2001, "/dev/ttys009"]]);

      const client = createRexClient({
        includeRemoteHosts: false,
        localCacheTtlMs: 5_000,
        debounceMs: 0,
        minReconcileIntervalMs: 1_500,
        safetyReconcileIntervalMs: 0,
        home: tmpdir(),
        hookStateDir: join(tmpdir(), "nonexistent-rex-inc-hooks"),
        readProcArgv: async (pid) => argvByPid.get(pid) ?? null,
        readProcTty: async (pid) => ttyByPid.get(pid) ?? null,
        spawnRex: () => {
          const child = new FakeRexChild();
          children.push(child);
          return child;
        },
        execRex: async (args) => {
          const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
          calls.push([...rest]);
          if (rest[0] === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "dev" }] }), stderr: "" };
          }
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-1",
                windows: [
                  {
                    window_id: "window:w-1",
                    label: "main",
                    focused_block_id: "block:b-1",
                    layers: [
                      {
                        blocks: Array.from({ length: N }, (_, idx) => ({
                          block_id: `block:b-${idx + 1}`,
                          label: `pane-${idx + 1}`,
                          creator_name: "com.superlogical.terminal",
                        })),
                      },
                    ],
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "block" && rest[1] === "call") {
            const bIdx = rest.indexOf("-b");
            const bid = rest[bIdx + 1]!;
            const method = rest[bIdx + 2]!;
            const num = Number(bid.split("-")[1] ?? "1");
            if (method === "process") {
              return {
                stdout: JSON.stringify({
                  child: { pid: 1000 + num, name: "zsh" },
                  foreground: { pid: 1100 + num, name: "claude", argv0: "claude", cwd: "/repo" },
                }),
                stderr: "",
              };
            }
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: `Claude ${num}` }), stderr: "" };
            if (method === "program_status") {
              return { stdout: JSON.stringify({ records: [{ app: "claude", state: "idle" }] }), stderr: "" };
            }
            if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      const sub = client.subscribe([
        { type: "pane.agent_status_changed" },
        { type: "pane.agent_detected" },
        { type: "pane.updated" },
      ]);
      const iter = sub[Symbol.asyncIterator]();
      try {
        expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });
        // Initial prime ran: 1 ls + 1 window ls + 10 * 5 block calls = 52 subprocesses.
        const callsAfterPrime = calls.length;
        expect(callsAfterPrime).toBe(52);
        calls.length = 0;

        // 1. program_status_changed with inline records -> patches working directly (0 CLI calls)
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_event",
                payload: {
                  block_id: "block:b-1",
                  creator_name: "com.superlogical.terminal",
                  name: "program_status_changed",
                  payload: { records: [{ app: "claude", state: "working", title: "Writing tests" }] },
                },
              },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_status_changed",
          data: { pane_id: "rex:block:b-1", agent_status: "working", title: "Writing tests" },
        });
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:b-1", agent_status: "working", title: "Writing tests" } },
        });
        expect(calls).toHaveLength(0);

        // 2. title_changed -> patches terminal_title directly (0 CLI calls)
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_event",
                payload: {
                  block_id: "block:b-2",
                  creator_name: "com.superlogical.terminal",
                  name: "title_changed",
                  payload: { title: "Claude 2 - refactoring" },
                },
              },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:b-2", title: "Claude 2 - refactoring", terminal_title: "Claude 2 - refactoring" } },
        });
        expect(calls).toHaveLength(0);

        // 3. pwd_changed -> patches cwd directly (0 CLI calls)
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_event",
                payload: {
                  block_id: "block:b-3",
                  creator_name: "com.superlogical.terminal",
                  name: "pwd_changed",
                  payload: { pwd: "file://localhost/repo/packages/core" },
                },
              },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:b-3", cwd: "/repo/packages/core", foreground_cwd: "/repo/packages/core" } },
        });
        expect(calls).toHaveLength(0);

        // 4. process_changed: claude -> codex (preserves local argv/TTY enrich + resolves session ref with 0 rex CLI calls!)
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_event",
                payload: {
                  block_id: "block:b-4",
                  creator_name: "com.superlogical.terminal",
                  name: "process_changed",
                  payload: {
                    generation: 5,
                    foreground: { pid: 2001, user_id: 1000, name: "codex", argv0: "codex", cwd: "/repo/codex" },
                    ancestors: [{ pid: 1004, user_id: 1000, name: "zsh" }],
                  },
                },
              },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_detected",
          data: { pane_id: "rex:block:b-4", agent: "codex", previous_agent: "claude" },
        });
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_status_changed",
          data: { pane_id: "rex:block:b-4", agent: "codex", agent_status: "unknown" },
        });
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: {
            pane: {
              pane_id: "rex:block:b-4",
              agent: "codex",
              foreground_cwd: "/repo/codex",
              agent_session: { kind: "id", value: "sess-codex-99" },
            },
          },
        });
        expect(calls).toHaveLength(0);

        // Out-of-order process_changed (lower generation 3 < 5) is ignored cleanly (0 CLI calls).
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_event",
                payload: {
                  block_id: "block:b-4",
                  creator_name: "com.superlogical.terminal",
                  name: "process_changed",
                  payload: {
                    generation: 3,
                    foreground: { pid: 1104, user_id: 1000, name: "zsh", argv0: "-zsh", cwd: "/repo" },
                  },
                },
              },
            },
          }) + "\n",
        );

        // 5. child_exited on block:b-5 -> clears agent & status directly (0 CLI calls)
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_event",
                payload: {
                  block_id: "block:b-5",
                  creator_name: "com.superlogical.terminal",
                  name: "child_exited",
                  payload: { exit_code: 0 },
                },
              },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_detected",
          data: { pane_id: "rex:block:b-5", agent: null, previous_agent: "claude" },
        });
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_status_changed",
          data: { pane_id: "rex:block:b-5", agent: null, agent_status: "unknown" },
        });
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:b-5", agent: null, agent_status: "unknown" } },
        });
        expect(calls).toHaveLength(0);

        // 6. block_closed on block:b-6 -> removes pane and emits agent_detected(null) directly (0 CLI calls)
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: { type: "block_closed", payload: { block_id: "block:b-6" } },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_detected",
          data: { pane_id: "rex:block:b-6", agent: null, previous_agent: "claude" },
        });
        expect(calls).toHaveLength(0);

        // Overview poll reuses the incrementally patched TTL cache (0 CLI calls!) and sees every patch.
        const overview = await client.listPanes();
        expect(calls).toHaveLength(0);
        expect(overview.panes).toHaveLength(N - 1);
        expect(overview.panes.find((p) => p.pane_id === "rex:block:b-1")?.agent_status).toBe("working");
        expect(overview.panes.find((p) => p.pane_id === "rex:block:b-2")?.title).toBe("Claude 2 - refactoring");
        expect(overview.panes.find((p) => p.pane_id === "rex:block:b-3")?.cwd).toBe("/repo/packages/core");
        expect(overview.panes.find((p) => p.pane_id === "rex:block:b-4")?.agent).toBe("codex");
        expect(overview.panes.find((p) => p.pane_id === "rex:block:b-4")?.agent_session?.value).toBe("sess-codex-99");
        expect(overview.panes.find((p) => p.pane_id === "rex:block:b-5")?.agent).toBeNull();
      } finally {
        sub.close();
        client.dispose();
      }
    });

    it("RexClient: targeted single-block refresh only inspects the changed block (1 CLI call for narrowed events, 4-5 for bare/created), never all N panes", async () => {
      const N = 10;
      const calls: string[][] = [];
      const children: FakeRexChild[] = [];
      const statusByBlock: Record<string, string> = {};
      const resumeByBlock: Record<string, string[]> = {};
      for (let i = 1; i <= N; i++) statusByBlock[`block:b-${i}`] = "idle";
      let blocks = Array.from({ length: N }, (_, idx) => ({
        block_id: `block:b-${idx + 1}`,
        label: `pane-${idx + 1}`,
        creator_name: "com.superlogical.terminal",
      }));

      const client = createRexClient({
        includeRemoteHosts: false,
        localCacheTtlMs: 5_000,
        debounceMs: 0,
        minReconcileIntervalMs: 0,
        safetyReconcileIntervalMs: 0,
        home: tmpdir(),
        hookStateDir: join(tmpdir(), "nonexistent-rex-target-hooks"),
        spawnRex: () => {
          const child = new FakeRexChild();
          children.push(child);
          return child;
        },
        execRex: async (args) => {
          const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
          calls.push([...rest]);
          if (rest[0] === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "dev" }] }), stderr: "" };
          }
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-1",
                windows: [{ window_id: "window:w-1", label: "main", focused_block_id: "block:b-1", layers: [{ blocks }] }],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "block" && rest[1] === "call") {
            const bIdx = rest.indexOf("-b");
            const bid = rest[bIdx + 1]!;
            const method = rest[bIdx + 2]!;
            if (bid === "block:b-missing") {
              throw Object.assign(new Error("block target not found"), { code: 3, stderr: "Error: block target not found" });
            }
            if (method === "process") {
              return {
                stdout: JSON.stringify({
                  child: { pid: 1000, name: "zsh" },
                  foreground: { pid: 2000, name: "claude", argv0: "claude", cwd: "/repo" },
                }),
                stderr: "",
              };
            }
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: bid }), stderr: "" };
            if (method === "program_status") {
              return { stdout: JSON.stringify({ records: [{ app: "claude", state: statusByBlock[bid] ?? "idle" }] }), stderr: "" };
            }
            if (method === "program_resume_records") {
              const cmd = resumeByBlock[bid];
              return { stdout: JSON.stringify({ records: cmd ? [{ command: cmd, chosen: true, trusted: true }] : [] }), stderr: "" };
            }
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      const sub = client.subscribe([
        { type: "pane.agent_status_changed" },
        { type: "pane.updated" },
      ]);
      const iter = sub[Symbol.asyncIterator]();
      try {
        expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });
        calls.length = 0;

        // 1. Payloadless program_status_changed on block:b-3 -> ONLY 1 `block call ... program_status` for block:b-3!
        statusByBlock["block:b-3"] = "blocked";
        children[0]!.stdout.write(
          JSON.stringify({ type: "block_event", session_id: "session:s-1", block_id: "block:b-3", name: "program_status_changed" }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_status_changed",
          data: { pane_id: "rex:block:b-3", agent_status: "blocked" },
        });
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:b-3", agent_status: "blocked" } },
        });
        expect(calls).toEqual([["block", "call", "-s", "session:s-1", "-b", "block:b-3", "program_status"]]);
        calls.length = 0;

        // 2. program_resume_changed on block:b-7 -> ONLY 1 `block call ... program_resume_records` for block:b-7!
        resumeByBlock["block:b-7"] = ["claude", "--resume", "sess-osc7577-7"];
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_event",
                payload: { block_id: "block:b-7", creator_name: "com.superlogical.terminal", name: "program_resume_changed" },
              },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:b-7", agent_session: { value: "sess-osc7577-7" } } },
        });
        expect(calls).toEqual([["block", "call", "-s", "session:s-1", "-b", "block:b-7", "program_resume_records"]]);
        calls.length = 0;

        // 3. block_created inside known session+window -> inspects ONLY the 1 new block (not all 11 blocks, no ls/window ls!)
        statusByBlock["block:b-11"] = "working";
        blocks = [...blocks, { block_id: "block:b-11", label: "pane-11", creator_name: "com.superlogical.terminal" }];
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_created",
                payload: { block_id: "block:b-11", window_id: "window:w-1", label: "pane-11" },
              },
            },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:b-11", agent_status: "working" } },
        });
        expect(calls.every((c) => c[0] === "block" && c.includes("block:b-11"))).toBe(true);
        expect(calls.length).toBeLessThanOrEqual(5);
      } finally {
        sub.close();
        client.dispose();
      }
    });

    it("RexClient: preserves live pre-write freshness guarantees (agentGet, agentPrompt, guardedSendKeys) even when incremental cache holds stale state", async () => {
      const children: FakeRexChild[] = [];
      let liveFgName = "claude";
      let liveFgPid = 5001;
      let liveStatus = "idle";
      let writeCalls = 0;

      const client = createRexClient({
        includeRemoteHosts: false,
        localCacheTtlMs: 60_000,
        debounceMs: 0,
        minReconcileIntervalMs: 1_500,
        safetyReconcileIntervalMs: 0,
        promptEnterDelayMs: 0,
        home: tmpdir(),
        hookStateDir: join(tmpdir(), "nonexistent-rex-fresh-hooks"),
        spawnRex: () => {
          const child = new FakeRexChild();
          children.push(child);
          return child;
        },
        execRex: async (args) => {
          const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
          if (rest[0] === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "dev" }] }), stderr: "" };
          }
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-1",
                windows: [
                  {
                    window_id: "window:w-1",
                    label: "main",
                    focused_block_id: "block:b-1",
                    layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "block" && rest[1] === "call") {
            const method = rest[rest.indexOf("-b") + 2]!;
            if (method === "process") {
              return {
                stdout: JSON.stringify({
                  child: { pid: 5000, name: "zsh" },
                  foreground: { pid: liveFgPid, name: liveFgName, argv0: liveFgName, cwd: "/repo" },
                }),
                stderr: "",
              };
            }
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
            if (method === "program_status") {
              return { stdout: JSON.stringify({ records: [{ app: "claude", state: liveStatus }] }), stderr: "" };
            }
            if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (rest[0] === "api" || rest[0] === "send" || rest[0] === "send-key") {
            writeCalls += 1;
            return { stdout: "{}", stderr: "" };
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      const sub = client.subscribe([{ type: "pane.agent_status_changed" }]);
      const iter = sub[Symbol.asyncIterator]();
      try {
        expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

        // Incremental patch marks cached snapshot as `done` (warm for 60s).
        children[0]!.stdout.write(
          JSON.stringify({
            type: "block_event",
            block_id: "block:b-1",
            name: "program_status_changed",
            payload: { records: [{ app: "claude", state: "done" }] },
          }) + "\n",
        );
        expect((await iter.next()).value).toMatchObject({
          event: "pane.agent_status_changed",
          data: { pane_id: "rex:block:b-1", agent_status: "done" },
        });

        // Overview cache now holds `done` (claude, pid 5001).
        expect((await client.listPanes()).panes[0]?.agent_status).toBe("done");

        // Now live process silently changes to `blocked` (without pushing an event yet).
        liveStatus = "blocked";
        // agentGet MUST read live (never stale incremental cache).
        expect((await client.agentGet("rex:block:b-1")).agent.agent_status).toBe("blocked");
        // agentPrompt MUST refuse with agent_blocked and perform ZERO writes.
        await expect(
          client.agentPrompt({ target: "rex:block:b-1", text: "hello", expectedPid: 5001 }),
        ).rejects.toMatchObject({ code: "agent_blocked" });
        expect(writeCalls).toBe(0);

        // Live process changes PID -> agentPrompt with old expectedPid MUST refuse with process_changed (0 writes).
        liveStatus = "idle";
        liveFgPid = 5099;
        await expect(
          client.agentPrompt({ target: "rex:block:b-1", text: "hello", expectedPid: 5001 }),
        ).rejects.toMatchObject({ code: "process_changed" });
        expect(writeCalls).toBe(0);

        // Live process exits back to zsh -> agentPrompt MUST refuse (never types into plain shell!).
        liveFgName = "zsh";
        await expect(
          client.agentPrompt({ target: "rex:block:b-1", text: "hello" }),
        ).rejects.toMatchObject({ code: "agent_not_found" });
        expect(writeCalls).toBe(0);
      } finally {
        sub.close();
        client.dispose();
      }
    });

    it("patches persisted block label on block_label_changed push events without shadowing by local customNames (#193)", async () => {
      const children: FakeRexChild[] = [];
      let blockLabel = "shell";
      const client = createRexClient({
        home: tmpdir(),
        hookStateDir: join(tmpdir(), "nonexistent-rex-label-event-hooks"),
        env: {},
        includeRemoteHosts: false,
        localCacheTtlMs: 60_000,
        debounceMs: 0,
        minReconcileIntervalMs: 0,
        safetyReconcileIntervalMs: 0,
        readProcArgv: async () => null,
        spawnRex: () => {
          const child = new FakeRexChild();
          children.push(child);
          return child;
        },
        execRex: async (args) => {
          const rest = args.filter((a) => a !== "--autostart=false");
          if (rest[0] === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
          }
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                windows: [
                  {
                    window_id: "window:w-1",
                    label: "Main",
                    focused_block_id: "block:89abcdef-0001",
                    layers: [
                      {
                        blocks: [
                          {
                            block_id: "block:89abcdef-0001",
                            label: blockLabel,
                            creator_name: "com.superlogical.terminal",
                          },
                        ],
                      },
                    ],
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "block" && rest[1] === "call") {
            const method = rest[rest.indexOf("-b") + 2]!;
            if (method === "process") {
              return {
                stdout: JSON.stringify({
                  child: { pid: 5000, name: "zsh" },
                  foreground: { pid: 5001, name: "claude", argv0: "claude", cwd: "/repo" },
                }),
                stderr: "",
              };
            }
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
            if (method === "program_status") {
              return { stdout: JSON.stringify({ records: [{ app: "claude", state: "idle" }] }), stderr: "" };
            }
            if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (rest[0] === "api" && rest[1] === "call" && rest[4] === "session.set_block_label") {
            const payload = JSON.parse(rest[5]!) as { label: string };
            blockLabel = payload.label.trim() || "Block 89abcdef";
            return { stdout: JSON.stringify({ revision: 2 }), stderr: "" };
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      const sub = client.subscribe([{ type: "pane.updated" }]);
      const iter = sub[Symbol.asyncIterator]();
      try {
        expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

        // Rename via client first (sets local override + persists in Rex).
        await client.renameAgent("rex:block:89abcdef-0001", "local-name");

        // External GUI rename arrives as a `block_label_changed` push event -> must override stale local customNames!
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_label_changed",
                payload: { block_id: "block:89abcdef-0001", label: "gui-renamed" },
              },
            },
          }) + "\n",
        );
        const ev1 = (await iter.next()).value;
        expect(ev1).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:89abcdef-0001", label: "gui-renamed" } },
        });
        expect((await client.agentList()).agents[0]?.name).toBe("gui-renamed");

        // Clearing back to Rex default `"Block 89abcdef"` maps `agent.name` to `null`.
        children[0]!.stdout.write(
          JSON.stringify({
            type: "session_event",
            payload: {
              session_id: "session:s-1",
              event: {
                type: "block_label_changed",
                payload: { block_id: "block:89abcdef-0001", label: "Block 89abcdef" },
              },
            },
          }) + "\n",
        );
        const ev2 = (await iter.next()).value;
        expect(ev2).toMatchObject({
          event: "pane.updated",
          data: { pane: { pane_id: "rex:block:89abcdef-0001", label: "Claude" } },
        });
        expect((await client.agentList()).agents[0]?.name).toBeNull();
      } finally {
        sub.close();
        client.dispose();
      }
    });
  });
});
