import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_HOOK_REQUESTS_GLOBAL,
  DEFAULT_MAX_HOOK_REQUESTS_PER_PANE,
  HOOK_REQUEST_ID_PREFIX,
  HookDecisionBroker,
  type HookBrokerChangeEvent,
} from "../server/hook-decision-broker.js";
import { formatHookWireResponse } from "../server/hook-decision-protocol.js";
import { HookDecisionServer, type HookDecisionConnection, type HookDecisionReply } from "../server/hook-decision-server.js";

class FakeHookConnection implements HookDecisionConnection {
  readonly sent: HookDecisionReply[] = [];
  private _open = true;
  private _replied = false;
  private readonly closeListeners = new Set<() => void>();
  failNextSendWith: Error | null = null;

  constructor(readonly nonce = "nonce-1") {}

  get isOpen(): boolean {
    return this._open;
  }

  get hasReplied(): boolean {
    return this._replied;
  }

  async send(reply: HookDecisionReply): Promise<void> {
    if (this._replied) throw new Error("Already replied");
    if (!this._open) throw new Error("Socket closed");
    this._replied = true;
    this.sent.push(reply);
    if (this.failNextSendWith) {
      const err = this.failNextSendWith;
      this.failNextSendWith = null;
      this._open = false;
      throw err;
    }
    this._open = false;
  }

  onClose(listener: () => void): () => void {
    if (!this._open) {
      queueMicrotask(listener);
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  destroy(): void {
    this.simulateDisconnect();
  }

  simulateDisconnect(): void {
    if (!this._open) return;
    this._open = false;
    for (const listener of [...this.closeListeners]) listener();
    this.closeListeners.clear();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("HookDecisionBroker", () => {
  it("handles concurrent double-click resolve(): first delivers once, second rejected with already_resolved and zero extra writes", async () => {
    const broker = new HookDecisionBroker();
    const conn = new FakeHookConnection("n-double");
    const admitted = broker.admit({
      connection: conn,
      paneId: "tmux:%1",
      sessionId: "sess-1",
      toolName: "Bash",
      ts: 1000,
    });
    expect(admitted.admitted).toBe(true);
    if (!admitted.admitted) return;

    const reqId = admitted.entry.requestId;
    expect(reqId.startsWith(HOOK_REQUEST_ID_PREFIX)).toBe(true);

    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });

    const p1 = broker.resolve(
      reqId,
      { type: "allow" },
      {
        verify: async () => {
          await verifyGate;
          return { ok: true };
        },
      },
    );
    // Second concurrent click while first is awaiting verify()
    const p2 = broker.resolve(reqId, { type: "allow" });

    // Second click resolves immediately as rejected/already_resolved before verifyGate even opens
    const res2 = await p2;
    expect(res2).toEqual({
      type: "rejected",
      code: "already_resolved",
      message: expect.any(String),
    });
    expect(conn.sent).toHaveLength(0);

    releaseVerify();
    const res1 = await p1;
    expect(res1.type).toBe("resolved");
    if (res1.type === "resolved") {
      expect(res1.requestId).toBe(reqId);
      expect(res1.action).toBe("allow");
    }

    // Exactly one reply written: strictly { action: "allow", requestId } (no updatedPermissions/updatedInput).
    expect(conn.sent).toEqual([{ action: "allow", requestId: reqId }]);
    expect(Object.keys(conn.sent[0]!).sort()).toEqual(["action", "requestId"]);

    // Late third click after terminal resolved also returns already_resolved with zero writes.
    const res3 = await broker.resolve(reqId, { type: "allow" });
    expect(res3).toMatchObject({ type: "rejected", code: "already_resolved" });
    expect(conn.sent).toHaveLength(1);
  });

  it("emits deny with optional message and omits interrupt unless interrupt === true", async () => {
    const broker = new HookDecisionBroker();

    const conn1 = new FakeHookConnection("n-deny-1");
    const a1 = broker.admit({ connection: conn1, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 100 });
    expect(a1.admitted).toBe(true);
    if (!a1.admitted) return;
    const r1 = await broker.resolve(a1.entry.requestId, { type: "deny", message: "No", interrupt: false });
    expect(r1.type).toBe("resolved");
    expect(conn1.sent).toEqual([{ action: "deny", requestId: a1.entry.requestId, message: "No" }]);
    expect("interrupt" in conn1.sent[0]!).toBe(false);

    const conn2 = new FakeHookConnection("n-deny-2");
    const a2 = broker.admit({ connection: conn2, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 101 });
    expect(a2.admitted).toBe(true);
    if (!a2.admitted) return;
    const r2 = await broker.resolve(a2.entry.requestId, { type: "deny", message: "Stopped", interrupt: true });
    expect(r2.type).toBe("resolved");
    expect(conn2.sent).toEqual([{ action: "deny", requestId: a2.entry.requestId, message: "Stopped", interrupt: true }]);
  });

  it("refuses Allow on expired, disconnected, or externally cancelled requests with zero decision bytes written", async () => {
    vi.useFakeTimers();
    const broker = new HookDecisionBroker({ defaultWaitMs: 1_000 });

    // 1. Expired (wait timeout)
    const connExp = new FakeHookConnection("n-exp");
    const aExp = broker.admit({ connection: connExp, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 100 });
    expect(aExp.admitted).toBe(true);
    if (!aExp.admitted) return;
    await vi.advanceTimersByTimeAsync(1_050);
    expect(connExp.sent).toEqual([{ action: "fallback", reason: "timeout" }]);
    expect(broker.get(aExp.entry.requestId)?.state).toBe("expired");
    const resExp = await broker.resolve(aExp.entry.requestId, { type: "allow" });
    expect(resExp).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(connExp.sent).toHaveLength(1); // still only the timeout fallback, zero decision bytes

    // 2. Disconnected
    const connDisc = new FakeHookConnection("n-disc");
    const aDisc = broker.admit({ connection: connDisc, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 200 });
    expect(aDisc.admitted).toBe(true);
    if (!aDisc.admitted) return;
    connDisc.simulateDisconnect();
    expect(broker.get(aDisc.entry.requestId)?.state).toBe("disconnected");
    const resDisc = await broker.resolve(aDisc.entry.requestId, { type: "allow" });
    expect(resDisc).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(connDisc.sent).toHaveLength(0);

    // 3. Externally cancelled
    const connCan = new FakeHookConnection("n-can");
    const aCan = broker.admit({ connection: connCan, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 300 });
    expect(aCan.admitted).toBe(true);
    if (!aCan.admitted) return;
    expect(broker.cancel(aCan.entry.requestId, "resolved_in_terminal")).toBe(true);
    expect(connCan.sent).toEqual([{ action: "cancelled", reason: "resolved_in_terminal" }]);
    const resCan = await broker.resolve(aCan.entry.requestId, { type: "allow" });
    expect(resCan).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(connCan.sent).toHaveLength(1);
  });

  it("writes zero decision bytes and avoids double-write when disconnect, cancel, or timer expiry happens mid-verifying", async () => {
    vi.useFakeTimers();
    const broker = new HookDecisionBroker({ defaultWaitMs: 500 });

    // A. Disconnect while verifying
    const conn1 = new FakeHookConnection("n-v1");
    const a1 = broker.admit({ connection: conn1, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 100 });
    if (!a1.admitted) throw new Error("expected admit");
    let release1!: () => void;
    const p1 = broker.resolve(
      a1.entry.requestId,
      { type: "allow" },
      {
        verify: async () => {
          await new Promise<void>((r) => {
            release1 = r;
          });
          return { ok: true };
        },
      },
    );
    conn1.simulateDisconnect();
    release1();
    const r1 = await p1;
    expect(r1).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(conn1.sent).toHaveLength(0);

    // B. External cancel while verifying
    const conn2 = new FakeHookConnection("n-v2");
    const a2 = broker.admit({ connection: conn2, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 200 });
    if (!a2.admitted) throw new Error("expected admit");
    let release2!: () => void;
    const p2 = broker.resolve(
      a2.entry.requestId,
      { type: "allow" },
      {
        verify: async () => {
          await new Promise<void>((r) => {
            release2 = r;
          });
          return { ok: true };
        },
      },
    );
    expect(broker.cancel(a2.entry.requestId, "resolved_in_terminal")).toBe(true);
    release2();
    const r2 = await p2;
    expect(r2).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(conn2.sent).toEqual([{ action: "cancelled", reason: "resolved_in_terminal" }]);

    // C. Timer expiry while verifying -> single fallback write, zero decision bytes
    const conn3 = new FakeHookConnection("n-v3");
    const a3 = broker.admit({ connection: conn3, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 300 });
    if (!a3.admitted) throw new Error("expected admit");
    let release3!: () => void;
    const p3 = broker.resolve(
      a3.entry.requestId,
      { type: "allow" },
      {
        verify: async () => {
          await new Promise<void>((r) => {
            release3 = r;
          });
          return { ok: true };
        },
      },
    );
    await vi.advanceTimersByTimeAsync(600);
    release3();
    const r3 = await p3;
    expect(r3).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(conn3.sent).toEqual([{ action: "fallback", reason: "timeout" }]);

    // D. verify() fails with identity_mismatch -> zero decision bytes, fallback released
    const conn4 = new FakeHookConnection("n-v4");
    const a4 = broker.admit({ connection: conn4, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 400 });
    if (!a4.admitted) throw new Error("expected admit");
    const r4 = await broker.resolve(
      a4.entry.requestId,
      { type: "allow" },
      {
        verify: async () => ({ ok: false, code: "identity_mismatch", message: "Foreground process changed" }),
      },
    );
    expect(r4).toEqual({ type: "rejected", code: "identity_mismatch", message: "Foreground process changed" });
    expect(conn4.sent).toEqual([{ action: "fallback", reason: "identity_mismatch" }]);
  });

  it("refuses Allow on truncated or allowScope='none' cards with truncated_dialog and zero decision bytes", async () => {
    const broker = new HookDecisionBroker();

    const connTrunc = new FakeHookConnection("n-trunc");
    const aTrunc = broker.admit({
      connection: connTrunc,
      paneId: "tmux:%1",
      sessionId: "s1",
      toolName: "Edit",
      ts: 100,
      truncated: true,
    });
    if (!aTrunc.admitted) throw new Error("expected admit");
    expect(aTrunc.entry.allowScope).toBe("none");

    const rTrunc = await broker.resolve(aTrunc.entry.requestId, { type: "allow" });
    expect(rTrunc).toMatchObject({ type: "rejected", code: "truncated_dialog" });
    expect(connTrunc.sent).toEqual([{ action: "fallback", reason: "truncated_dialog" }]);

    // Explicit allowScope: "none" without truncated flag is also refused for Allow.
    const connNone = new FakeHookConnection("n-none");
    const aNone = broker.admit({
      connection: connNone,
      paneId: "tmux:%1",
      sessionId: "s1",
      toolName: "Bash",
      ts: 101,
      allowScope: "none",
    });
    if (!aNone.admitted) throw new Error("expected admit");
    const rNone = await broker.resolve(aNone.entry.requestId, { type: "allow" });
    expect(rNone).toMatchObject({ type: "rejected", code: "truncated_dialog" });
    expect(connNone.sent).toEqual([{ action: "fallback", reason: "truncated_dialog" }]);

    // Deny on a truncated card IS still permitted.
    const connDeny = new FakeHookConnection("n-deny-trunc");
    const aDeny = broker.admit({
      connection: connDeny,
      paneId: "tmux:%1",
      sessionId: "s1",
      toolName: "Edit",
      ts: 102,
      truncated: true,
    });
    if (!aDeny.admitted) throw new Error("expected admit");
    const rDeny = await broker.resolve(aDeny.entry.requestId, { type: "deny", message: "Denied" });
    expect(rDeny.type).toBe("resolved");
    expect(connDeny.sent).toEqual([{ action: "deny", requestId: aDeny.entry.requestId, message: "Denied" }]);
  });

  it("returns uncertain (never rejected, never retried) on post-write transport error and blocks subsequent clicks", async () => {
    const broker = new HookDecisionBroker();
    const conn = new FakeHookConnection("n-err");
    conn.failNextSendWith = new Error("EPIPE broken pipe");

    const a = broker.admit({ connection: conn, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 100 });
    if (!a.admitted) throw new Error("expected admit");

    const res = await broker.resolve(a.entry.requestId, { type: "allow" });
    expect(res.type).toBe("uncertain");
    expect(broker.get(a.entry.requestId)?.state).toBe("uncertain");
    expect(conn.sent).toHaveLength(1);

    // Subsequent click MUST NOT retry and reports already_resolved
    const retry = await broker.resolve(a.entry.requestId, { type: "allow" });
    expect(retry).toMatchObject({ type: "rejected", code: "already_resolved" });
    expect(conn.sent).toHaveLength(1);
    expect(broker.stats().uncertain).toBe(1);
  });

  it("tracks concurrent subagent requests independently and supports FIFO cancelMatching", async () => {
    const broker = new HookDecisionBroker();
    const cA1First = new FakeHookConnection("a1-1");
    const cA1Second = new FakeHookConnection("a1-2");
    const cA2 = new FakeHookConnection("a2-1");

    const r1 = broker.admit({ connection: cA1First, paneId: "tmux:%1", sessionId: "s1", agentId: "a1", toolName: "Bash", ts: 100 });
    const r2 = broker.admit({ connection: cA1Second, paneId: "tmux:%1", sessionId: "s1", agentId: "a1", toolName: "Bash", ts: 200 });
    const r3 = broker.admit({ connection: cA2, paneId: "tmux:%1", sessionId: "s1", agentId: "a2", toolName: "Edit", ts: 300 });
    if (!r1.admitted || !r2.admitted || !r3.admitted) throw new Error("expected admit");

    expect(broker.listPending({ paneId: "tmux:%1" })).toHaveLength(3);

    // FIFO cancelMatching cancels ONLY oldest matching (paneId, sessionId, agentId="a1", toolName="Bash")
    const cancelled = broker.cancelMatching(
      { paneId: "tmux:%1", sessionId: "s1", agentId: "a1", toolName: "Bash" },
      "post_tool_use",
      { fifo: true },
    );
    expect(cancelled).toEqual([r1.entry.requestId]);
    expect(cA1First.sent).toEqual([{ action: "cancelled", reason: "post_tool_use" }]);
    expect(cA1Second.sent).toHaveLength(0);
    expect(cA2.sent).toHaveLength(0);

    // Resolving a1's second request leaves a2 still waiting
    const allowA1 = await broker.resolve(r2.entry.requestId, { type: "allow" });
    expect(allowA1.type).toBe("resolved");
    expect(broker.listPending({ paneId: "tmux:%1" }).map((e) => e.requestId)).toEqual([r3.entry.requestId]);
    expect(cA2.sent).toHaveLength(0);

    // cancelAllForPane cancels remaining a2
    expect(broker.cancelAllForPane("tmux:%1", "session_closed")).toEqual([r3.entry.requestId]);
    expect(cA2.sent).toEqual([{ action: "cancelled", reason: "session_closed" }]);
    expect(broker.listPending()).toHaveLength(0);
  });

  it("enforces per-pane (8) and global (64) capacity caps with immediate fallback/capacity_exceeded", async () => {
    const broker = new HookDecisionBroker();

    // Fill pane 0 to per-pane cap (8)
    for (let i = 0; i < DEFAULT_MAX_HOOK_REQUESTS_PER_PANE; i++) {
      const res = broker.admit({
        connection: new FakeHookConnection(`p0-${i}`),
        paneId: "tmux:%0",
        sessionId: "s0",
        toolName: "Bash",
        ts: 100 + i,
      });
      expect(res.admitted).toBe(true);
    }

    // 9th on same pane is rejected immediately with fallback/capacity_exceeded
    const conn9 = new FakeHookConnection("p0-overflow");
    const overPane = broker.admit({
      connection: conn9,
      paneId: "tmux:%0",
      sessionId: "s0",
      toolName: "Bash",
      ts: 200,
    });
    expect(overPane).toEqual({ admitted: false, reason: "capacity_exceeded" });
    expect(conn9.sent).toEqual([{ action: "fallback", reason: "capacity_exceeded" }]);

    // Fill remaining panes up to global cap (64)
    const remaining = DEFAULT_MAX_HOOK_REQUESTS_GLOBAL - DEFAULT_MAX_HOOK_REQUESTS_PER_PANE;
    for (let i = 0; i < remaining; i++) {
      const paneIdx = 1 + Math.floor(i / DEFAULT_MAX_HOOK_REQUESTS_PER_PANE);
      const res = broker.admit({
        connection: new FakeHookConnection(`g-${i}`),
        paneId: `tmux:%${paneIdx}`,
        sessionId: `s-${paneIdx}`,
        toolName: "Bash",
        ts: 300 + i,
      });
      expect(res.admitted).toBe(true);
    }
    expect(broker.stats().active).toBe(DEFAULT_MAX_HOOK_REQUESTS_GLOBAL);

    // 65th global request on a fresh pane is rejected immediately
    const conn65 = new FakeHookConnection("g-overflow");
    const overGlobal = broker.admit({
      connection: conn65,
      paneId: "tmux:%99",
      sessionId: "s-99",
      toolName: "Bash",
      ts: 999,
    });
    expect(overGlobal).toEqual({ admitted: false, reason: "capacity_exceeded" });
    expect(conn65.sent).toEqual([{ action: "fallback", reason: "capacity_exceeded" }]);
    expect(broker.stats().capacityRejected).toBe(2);
    // Verify stats values are strictly integers (no payload strings)
    for (const val of Object.values(broker.stats())) {
      expect(typeof val).toBe("number");
      expect(Number.isInteger(val)).toBe(true);
    }

    await broker.stop();
  });

  it("caps terminal entry retention and broker.stop() sends fallback/server_stopping and clears timers", async () => {
    vi.useFakeTimers();
    const broker = new HookDecisionBroker({ maxTerminalRetention: 3, defaultWaitMs: 5_000 });
    const ids: string[] = [];

    for (let i = 0; i < 5; i++) {
      const conn = new FakeHookConnection(`ret-${i}`);
      const a = broker.admit({ connection: conn, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: i });
      if (!a.admitted) throw new Error("expected admit");
      ids.push(a.entry.requestId);
      await broker.resolve(a.entry.requestId, { type: "allow" });
    }

    // Oldest 2 evicted, newest 3 retained as already_resolved
    expect(broker.get(ids[0]!)).toBeUndefined();
    expect(broker.get(ids[1]!)).toBeUndefined();
    expect(broker.get(ids[2]!)?.state).toBe("resolved");
    expect(broker.get(ids[4]!)?.state).toBe("resolved");
    expect(await broker.resolve(ids[0]!, { type: "allow" })).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(await broker.resolve(ids[4]!, { type: "allow" })).toMatchObject({ type: "rejected", code: "already_resolved" });

    // Admit two waiting entries and call stop()
    const w1 = new FakeHookConnection("w1");
    const w2 = new FakeHookConnection("w2");
    const a1 = broker.admit({ connection: w1, paneId: "tmux:%1", sessionId: "s1", toolName: "Bash", ts: 10 });
    const a2 = broker.admit({ connection: w2, paneId: "tmux:%2", sessionId: "s2", toolName: "Edit", ts: 11 });
    expect(a1.admitted && a2.admitted).toBe(true);

    const events: string[] = [];
    broker.onChange((ev) => events.push(`${ev.type}:${ev.reason ?? ""}`));

    await broker.stop("server_stopping");
    expect(w1.sent).toEqual([{ action: "fallback", reason: "server_stopping" }]);
    expect(w2.sent).toEqual([{ action: "fallback", reason: "server_stopping" }]);
    expect(broker.listPending()).toHaveLength(0);
    expect(events).toEqual(["cancelled:server_stopping", "cancelled:server_stopping"]);

    // Advancing timers after stop must NOT fire any timeout or write again
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w1.sent).toHaveLength(1);
    expect(w2.sent).toHaveLength(1);
  });

  it("integrates with HookDecisionServer over a real Unix socket for allow and client-disconnect flows", async () => {
    const dir = fs.mkdtempSync(path.join("/tmp", "pmx-brk-"));
    const sockPath = path.join(dir, "hook", "s");
    const broker = new HookDecisionBroker({ defaultWaitMs: 5_000 });
    const admittedIds: string[] = [];
    let onAdmit!: () => void;
    let admitPromise = new Promise<void>((r) => {
      onAdmit = r;
    });

    const server = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: (req, conn) => {
        const res = broker.admit({
          connection: conn,
          paneId: req.pane?.tmux ? `tmux:${req.pane.tmux}` : "tmux:%0",
          sessionId: req.sessionId ?? "s1",
          toolName: req.toolName ?? "Bash",
          ts: req.ts ?? Date.now(),
        });
        if (res.admitted) {
          admittedIds.push(res.entry.requestId);
          onAdmit();
        }
      },
    });

    try {
      expect((await server.start()).ok).toBe(true);

      // 1. Live client connects, waits, broker resolves allow, client receives exact NDJSON reply
      const client1 = net.connect({ path: sockPath });
      const reply1Promise = new Promise<string>((resolve, reject) => {
        let buf = "";
        client1.once("connect", () => {
          client1.write(
            `${JSON.stringify({ v: 1, nonce: "live-1", agent: "test", event: "PermissionRequest", pane: { tmux: "%3" }, sessionId: "s1", toolName: "Bash", ts: Date.now() })}\n`,
          );
        });
        client1.on("data", (c) => {
          buf += c.toString("utf8");
        });
        client1.once("end", () => resolve(buf));
        client1.once("error", reject);
      });

      await admitPromise;
      const id1 = admittedIds[0]!;
      const [res1, resDup] = await Promise.all([
        broker.resolve(id1, { type: "allow" }),
        broker.resolve(id1, { type: "allow" }),
      ]);
      expect(res1.type).toBe("resolved");
      expect(resDup).toMatchObject({ type: "rejected", code: "already_resolved" });
      expect(JSON.parse(await reply1Promise)).toEqual({
        v: 1,
        nonce: "live-1",
        action: "allow",
        requestId: id1,
      });

      // 2. Live client disconnects mid-wait -> broker transitions to disconnected and refuses Allow
      admitPromise = new Promise<void>((r) => {
        onAdmit = r;
      });
      const disconnected = new Promise<void>((resolve) => {
        const unsub = broker.onChange((ev) => {
          if (ev.type === "disconnected") {
            unsub();
            resolve();
          }
        });
      });

      const client2 = net.connect({ path: sockPath });
      client2.once("connect", () => {
        client2.write(
          `${JSON.stringify({ v: 1, nonce: "live-2", agent: "test", event: "PermissionRequest", pane: { tmux: "%3" }, sessionId: "s1", toolName: "Bash", ts: Date.now() })}\n`,
        );
      });
      await admitPromise;
      const id2 = admittedIds[1]!;
      client2.destroy();
      await disconnected;

      expect(broker.get(id2)?.state).toBe("disconnected");
      expect(await broker.resolve(id2, { type: "allow" })).toMatchObject({ type: "rejected", code: "not_pending" });
    } finally {
      await broker.stop();
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("getActivePermission reports waiting/verifying requests for exact (paneId, sessionId) and clears on delivering, resolve, cancel, disconnect, expiry, or stop (#409)", async () => {
    let clockMs = 10_000;
    const broker = new HookDecisionBroker({ defaultWaitMs: 5_000, now: () => clockMs });

    expect(broker.getActivePermission("tmux:%1", "sess-1")).toBeNull();
    expect(broker.getActivePermission("", "sess-1")).toBeNull();
    expect(broker.getActivePermission("tmux:%1", "")).toBeNull();

    const conn1 = new FakeHookConnection("n-1");
    const a1 = broker.admit({
      connection: conn1,
      paneId: "tmux:%1",
      sessionId: "sess-1",
      toolName: "Bash",
      ts: 9_900,
      ancestors: [501, 3000],
    });
    expect(a1.admitted).toBe(true);
    if (!a1.admitted) return;

    // Exact match returns ts + ancestors; mismatched paneId or sessionId returns null.
    expect(broker.getActivePermission("tmux:%1", "sess-1")).toEqual({ ts: 9_900, ancestors: [501, 3000] });
    expect(broker.getActivePermission("tmux:%2", "sess-1")).toBeNull();
    expect(broker.getActivePermission("tmux:%1", "sess-2")).toBeNull();

    // Concurrent second request on same (paneId, sessionId) reports the newest ts.
    const conn2 = new FakeHookConnection("n-2");
    const a2 = broker.admit({
      connection: conn2,
      paneId: "tmux:%1",
      sessionId: "sess-1",
      agentId: "sub-1",
      toolName: "Edit",
      ts: 10_100,
      ancestors: [502, 3000],
    });
    expect(a2.admitted).toBe(true);
    if (!a2.admitted) return;
    expect(broker.getActivePermission("tmux:%1", "sess-1")).toEqual({ ts: 10_100, ancestors: [502, 3000] });

    // Cancelling the newer request falls back to the remaining active one.
    expect(broker.cancel(a2.entry.requestId, "resolved_in_terminal")).toBe(true);
    expect(broker.getActivePermission("tmux:%1", "sess-1")).toEqual({ ts: 9_900, ancestors: [501, 3000] });

    // Remains active during "verifying", then clears once "delivering" / "resolved".
    let releaseVerify!: () => void;
    let releaseSend!: () => void;
    let insideSend = false;
    const origSend = conn1.send.bind(conn1);
    conn1.send = async (reply) => {
      insideSend = true;
      await new Promise<void>((r) => {
        releaseSend = r;
      });
      await origSend(reply);
    };
    const resolving = broker.resolve(
      a1.entry.requestId,
      { type: "allow" },
      {
        verify: async () => {
          await new Promise<void>((r) => {
            releaseVerify = r;
          });
          return { ok: true };
        },
      },
    );
    expect(broker.get(a1.entry.requestId)?.state).toBe("verifying");
    expect(broker.getActivePermission("tmux:%1", "sess-1")).toEqual({ ts: 9_900, ancestors: [501, 3000] });

    releaseVerify();
    await vi.waitFor(() => expect(insideSend).toBe(true));
    expect(broker.get(a1.entry.requestId)?.state).toBe("delivering");
    expect(broker.getActivePermission("tmux:%1", "sess-1")).toBeNull();

    releaseSend();
    expect((await resolving).type).toBe("resolved");
    expect(broker.getActivePermission("tmux:%1", "sess-1")).toBeNull();

    // Clock-expired entry (even before timer fires) returns null.
    const conn3 = new FakeHookConnection("n-3");
    const a3 = broker.admit({
      connection: conn3,
      paneId: "hc:t1",
      sessionId: "sess-hc",
      toolName: "Bash",
      ts: 10_200,
      waitMs: 1_000,
    });
    expect(a3.admitted).toBe(true);
    expect(broker.getActivePermission("hc:t1", "sess-hc")).toEqual({ ts: 10_200 });
    clockMs = 11_000;
    expect(broker.getActivePermission("hc:t1", "sess-hc")).toBeNull();

    // Disconnected entry returns null.
    clockMs = 10_300;
    const conn4 = new FakeHookConnection("n-4");
    broker.admit({
      connection: conn4,
      paneId: "hc:t2",
      sessionId: "sess-hc2",
      toolName: "Bash",
      ts: 10_300,
    });
    expect(broker.getActivePermission("hc:t2", "sess-hc2")).toEqual({ ts: 10_300 });
    conn4.simulateDisconnect();
    expect(broker.getActivePermission("hc:t2", "sess-hc2")).toBeNull();

    // Stopped broker returns null.
    const conn5 = new FakeHookConnection("n-5");
    broker.admit({
      connection: conn5,
      paneId: "hc:t3",
      sessionId: "sess-hc3",
      toolName: "Bash",
      ts: 10_300,
    });
    await broker.stop();
    expect(broker.getActivePermission("hc:t3", "sess-hc3")).toBeNull();
  });

  it("fallback() releases a waiting entry with zero allow bytes, handles concurrency/terminal states, and survives send errors", async () => {
    const broker = new HookDecisionBroker();
    const events: HookBrokerChangeEvent[] = [];
    broker.onChange((event) => events.push(event));

    // 1. Waiting entry -> sends { action: "fallback", reason }, finalizes to cancelled, clears active/permission state.
    const conn1 = new FakeHookConnection("n-fb-1");
    const a1 = broker.admit({
      connection: conn1,
      paneId: "tmux:%1",
      sessionId: "sess-1",
      toolName: "Bash",
      ts: 1000,
    });
    expect(a1.admitted).toBe(true);
    if (!a1.admitted) return;

    const [fb1, fbDup, resolveRace] = await Promise.all([
      broker.fallback(a1.entry.requestId, "non_once_option"),
      broker.fallback(a1.entry.requestId, "non_once_option"),
      broker.resolve(a1.entry.requestId, { type: "allow" }),
    ]);
    expect(fb1).toEqual({ type: "fallback", requestId: a1.entry.requestId });
    expect(fbDup).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(resolveRace).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(conn1.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(broker.listPending({ paneId: "tmux:%1" })).toEqual([]);
    expect(broker.getActivePermission("tmux:%1", "sess-1")).toBeNull();
    expect(broker.get(a1.entry.requestId)).toMatchObject({
      state: "cancelled",
      terminalReason: "non_once_option",
    });
    expect(events.filter((e) => e.requestId === a1.entry.requestId).map((e) => [e.type, e.reason])).toEqual([
      ["admitted", undefined],
      ["cancelled", "non_once_option"],
    ]);
    expect(broker.stats()).toMatchObject({ active: 0, allowed: 0, denied: 0, fallbacks: 1 });

    // 2. Missing / expired / disconnected entries -> rejected with not_pending.
    expect(await broker.fallback(`${HOOK_REQUEST_ID_PREFIX}unknown`, "non_once_option")).toMatchObject({
      type: "rejected",
      code: "not_pending",
    });
    const connDisc = new FakeHookConnection("n-fb-disc");
    const aDisc = broker.admit({
      connection: connDisc,
      paneId: "tmux:%1",
      sessionId: "sess-1",
      toolName: "Bash",
      ts: 1001,
    });
    if (!aDisc.admitted) return;
    connDisc.simulateDisconnect();
    expect(await broker.fallback(aDisc.entry.requestId, "non_once_option")).toMatchObject({
      type: "rejected",
      code: "not_pending",
    });

    // 3. Already resolved or in-flight verifying entries -> rejected with already_resolved without clobbering.
    const connRes = new FakeHookConnection("n-fb-res");
    const aRes = broker.admit({
      connection: connRes,
      paneId: "tmux:%1",
      sessionId: "sess-1",
      toolName: "Bash",
      ts: 1002,
    });
    if (!aRes.admitted) return;
    let releaseVerify!: () => void;
    const inFlight = broker.resolve(
      aRes.entry.requestId,
      { type: "allow" },
      {
        verify: async () => {
          await new Promise<void>((r) => {
            releaseVerify = r;
          });
          return { ok: true };
        },
      },
    );
    expect(await broker.fallback(aRes.entry.requestId, "non_once_option")).toMatchObject({
      type: "rejected",
      code: "already_resolved",
    });
    releaseVerify();
    expect((await inFlight).type).toBe("resolved");
    expect(await broker.fallback(aRes.entry.requestId, "non_once_option")).toMatchObject({
      type: "rejected",
      code: "already_resolved",
    });
    expect(connRes.sent).toEqual([{ action: "allow", requestId: aRes.entry.requestId }]);

    // 4. send("fallback") transport error -> destroys socket cleanly, finalizes to cancelled, zero allow bytes.
    const connErr = new FakeHookConnection("n-fb-err");
    connErr.failNextSendWith = new Error("EPIPE");
    let destroyed = false;
    const origDestroy = connErr.destroy.bind(connErr);
    connErr.destroy = () => {
      destroyed = true;
      origDestroy();
    };
    const aErr = broker.admit({
      connection: connErr,
      paneId: "tmux:%1",
      sessionId: "sess-1",
      toolName: "Edit",
      ts: 1003,
    });
    if (!aErr.admitted) return;
    const fbErr = await broker.fallback(aErr.entry.requestId, "non_once_option");
    expect(fbErr).toEqual({ type: "fallback", requestId: aErr.entry.requestId });
    expect(destroyed).toBe(true);
    expect(connErr.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(broker.get(aErr.entry.requestId)).toMatchObject({
      state: "cancelled",
      terminalReason: "non_once_option",
    });
  });

  it("formatHookWireResponse structurally omits updatedPermissions and updatedInput on allow replies", () => {
    const pollutedAllow = {
      action: "allow" as const,
      requestId: `${HOOK_REQUEST_ID_PREFIX}strict-1`,
      updatedPermissions: [{ type: "addRules", behavior: "allow", destination: "session" }],
      updatedInput: { command: "rm -rf /" },
    } as unknown as HookDecisionReply;

    const wire = formatHookWireResponse("nonce-strict", pollutedAllow);
    expect(wire).toEqual({
      v: 1,
      nonce: "nonce-strict",
      action: "allow",
      requestId: `${HOOK_REQUEST_ID_PREFIX}strict-1`,
    });
    expect(Object.keys(wire).sort()).toEqual(["action", "nonce", "requestId", "v"]);
    expect(Object.hasOwn(wire, "updatedPermissions")).toBe(false);
    expect(Object.hasOwn(wire, "updatedInput")).toBe(false);
  });
});
