import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  emptyPendingSteersSnapshot,
  formatPendingSteerWireText,
  muxPendingSteersRpc,
  muxPendingSteersSub,
  PENDING_STEER_TEXT_MAX_CHARS,
  pendingSteersSnapshotSchema,
  type PendingSteersSnapshot,
} from "../shared/pending-steers.js";
import { MAX_PENDING_STEER_ENTRIES, PendingSteerStore } from "../server/pending-steers.js";
import { STEERS_ACCESS_RETRY_MS } from "../server/rpc-steers.js";
import { CHAT_ACCESS_REFUSAL } from "../server/rpc-support.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { callerPaseo, outsideScope } from "./fake-chat-access.js";
import { makeFakeAdapter } from "./fake-harness.js";

function makeSnapshot(agentId: string, texts: string[], overrides: Partial<PendingSteersSnapshot> = {}): PendingSteersSnapshot {
  return {
    agentId,
    harness: "pi",
    harnessLabel: "Pi",
    items: texts.map((text, index) => ({
      id: `steer-${index + 1}`,
      text,
      queuedAt: `2026-12-11T12:00:0${index}.000Z`,
    })),
    terminalEditHint: "Option+Up in terminal to edit queued messages",
    ...overrides,
  };
}

/** Lets the access check and the push that follows it finish. */
async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("shared pending-steers contract", () => {
  it("formats wire text by trimming and truncating to PENDING_STEER_TEXT_MAX_CHARS", () => {
    expect(formatPendingSteerWireText("  hello world  ")).toBe("hello world");
    const longText = "a".repeat(PENDING_STEER_TEXT_MAX_CHARS + 50);
    const formatted = formatPendingSteerWireText(longText);
    expect(formatted).toHaveLength(PENDING_STEER_TEXT_MAX_CHARS);
    expect(formatted.endsWith("…")).toBe(true);
    expect(() =>
      pendingSteersSnapshotSchema.parse(makeSnapshot("agent-1", [formatted])),
    ).not.toThrow();
  });
});

describe("PendingSteerStore", () => {
  it("returns empty default snapshot for unknown agentId", () => {
    const store = new PendingSteerStore();
    expect(store.get("agent-missing")).toEqual(emptyPendingSteersSnapshot("agent-missing"));
  });

  it("notifies subscribers on changes, deduplicates identical snapshots, and isolates per agentId", () => {
    const store = new PendingSteerStore();
    const seenA: PendingSteersSnapshot[] = [];
    const seenB: PendingSteersSnapshot[] = [];
    const unsubA = store.subscribe("agent-a", (snap) => seenA.push(snap));
    const unsubB = store.subscribe("agent-b", (snap) => seenB.push(snap));

    const snap1 = makeSnapshot("agent-a", ["focus on tests"]);
    store.set("agent-a", snap1);
    // Identical update is deduplicated
    store.set("agent-a", makeSnapshot("agent-a", ["focus on tests"]));
    expect(seenA).toHaveLength(1);
    expect(seenA[0]).toEqual(snap1);
    expect(seenB).toHaveLength(0);

    // Second item triggers an update
    const snap2 = makeSnapshot("agent-a", ["focus on tests", "also check docs"]);
    store.set("agent-a", snap2);
    expect(seenA).toHaveLength(2);
    expect(seenA[1]).toEqual(snap2);

    // Clearing emits empty snapshot once; repeated clear is a no-op
    store.clear("agent-a");
    store.clear("agent-a");
    store.set("agent-a", emptyPendingSteersSnapshot("agent-a"));
    expect(seenA).toHaveLength(3);
    expect(seenA[2]).toEqual(emptyPendingSteersSnapshot("agent-a"));
    expect(store.get("agent-a")).toEqual(emptyPendingSteersSnapshot("agent-a"));

    // Idempotent unsubscribe stops future events
    unsubA();
    unsubA();
    store.set("agent-a", snap1);
    expect(seenA).toHaveLength(3);
    unsubB();
  });

  it("prevents a stale owner from clearing a replacement owner's pending steers", () => {
    const store = new PendingSteerStore();
    const oldSession = { id: "old" };
    const newSession = { id: "new" };
    const events: PendingSteersSnapshot[] = [];
    store.subscribe("agent-1", (snap) => events.push(snap));

    store.set("agent-1", makeSnapshot("agent-1", ["from old"]), oldSession);
    store.set("agent-1", makeSnapshot("agent-1", ["from new"]), newSession);
    // Late close of oldSession must NOT clobber newSession's queue
    store.clear("agent-1", oldSession);
    expect(store.get("agent-1").items.map((i) => i.text)).toEqual(["from new"]);
    expect(events).toHaveLength(2);

    // Matching owner clears cleanly
    store.clear("agent-1", newSession);
    expect(store.get("agent-1").items).toEqual([]);
    expect(events).toHaveLength(3);
  });

  it("defensively clones snapshots and isolates throwing subscribers", () => {
    const store = new PendingSteerStore();
    const received: PendingSteersSnapshot[] = [];
    store.subscribe("agent-1", () => {
      throw new Error("broken subscriber");
    });
    store.subscribe("agent-1", (snap) => {
      snap.items[0]!.text = "mutated by subscriber";
      received.push(snap);
    });

    const input = makeSnapshot("agent-1", ["original"]);
    store.set("agent-1", input);
    input.items[0]!.text = "mutated by caller";

    expect(received).toHaveLength(1);
    expect(store.get("agent-1").items[0]!.text).toBe("original");
  });

  it("evicts oldest stale entries past maxEntries and notifies evicted subscribers with empty snapshots (#251)", () => {
    expect(MAX_PENDING_STEER_ENTRIES).toBeGreaterThanOrEqual(128);
    const store = new PendingSteerStore({ maxEntries: 3 });
    const events1: PendingSteersSnapshot[] = [];
    const events2: PendingSteersSnapshot[] = [];
    const events3: PendingSteersSnapshot[] = [];
    store.subscribe("agent-1", (snap) => events1.push(snap));
    store.subscribe("agent-2", (snap) => events2.push(snap));
    store.subscribe("agent-3", (snap) => events3.push(snap));

    store.set("agent-1", makeSnapshot("agent-1", ["first"]));
    store.set("agent-2", makeSnapshot("agent-2", ["second"]));
    store.set("agent-3", makeSnapshot("agent-3", ["third"]));
    // Refresh agent-1 so agent-2 becomes the oldest untouched entry.
    store.set("agent-1", makeSnapshot("agent-1", ["first", "updated"]));
    expect(store.size).toBe(3);

    // Adding agent-4 evicts agent-2 (oldest untouched) and notifies its subscribers with an empty snapshot.
    store.set("agent-4", makeSnapshot("agent-4", ["fourth"]));
    expect(store.size).toBe(3);
    expect(store.get("agent-2")).toEqual(emptyPendingSteersSnapshot("agent-2"));
    expect(events2.at(-1)).toEqual(emptyPendingSteersSnapshot("agent-2"));
    expect(store.get("agent-1").items.map((i) => i.text)).toEqual(["first", "updated"]);
    expect(store.get("agent-3").items.map((i) => i.text)).toEqual(["third"]);
    expect(store.get("agent-4").items.map((i) => i.text)).toEqual(["fourth"]);
    expect(events1).toHaveLength(2);
    expect(events3).toHaveLength(1);
  });

  it("never evicts entries belonging to active sessions even when cap is reached or exceeded (#251)", () => {
    const activeAgents = new Set<string>(["active-1", "active-2", "active-3"]);
    const owner1 = { id: "s1" };
    const owner2 = { id: "s2" };
    const owner3 = { id: "s3" };
    const activeOwners = new Map<string, object>([
      ["active-1", owner1],
      ["active-2", owner2],
      ["active-3", owner3],
    ]);
    const store = new PendingSteerStore({
      maxEntries: 2,
      isActive: (agentId, owner) => activeAgents.has(agentId) && activeOwners.get(agentId) === owner,
    });

    const active1Events: PendingSteersSnapshot[] = [];
    const active2Events: PendingSteersSnapshot[] = [];
    const stale1Events: PendingSteersSnapshot[] = [];
    store.subscribe("active-1", (snap) => active1Events.push(snap));
    store.subscribe("active-2", (snap) => active2Events.push(snap));
    store.subscribe("stale-1", (snap) => stale1Events.push(snap));

    // Seed active-1 (oldest), then stale-1, then active-2 -> over cap (3 > 2), so stale-1 MUST be evicted, NOT active-1.
    store.set("active-1", makeSnapshot("active-1", ["keep me 1"]), owner1);
    store.set("stale-1", makeSnapshot("stale-1", ["orphaned"]), { id: "dead" });
    store.set("active-2", makeSnapshot("active-2", ["keep me 2"]), owner2);

    expect(store.size).toBe(2);
    expect(store.get("stale-1")).toEqual(emptyPendingSteersSnapshot("stale-1"));
    expect(stale1Events.at(-1)).toEqual(emptyPendingSteersSnapshot("stale-1"));
    expect(store.get("active-1").items.map((i) => i.text)).toEqual(["keep me 1"]);
    expect(store.get("active-2").items.map((i) => i.text)).toEqual(["keep me 2"]);
    expect(active1Events).toHaveLength(1);
    expect(active2Events).toHaveLength(1);

    // Adding a 3rd active session exceeds maxEntries=2; ALL 3 active sessions MUST be preserved.
    store.set("active-3", makeSnapshot("active-3", ["keep me 3"]), owner3);
    expect(store.size).toBe(3);
    expect(store.get("active-1").items.map((i) => i.text)).toEqual(["keep me 1"]);
    expect(store.get("active-2").items.map((i) => i.text)).toEqual(["keep me 2"]);
    expect(store.get("active-3").items.map((i) => i.text)).toEqual(["keep me 3"]);

    // Flood of stale writes while active sessions >= maxEntries stays bounded (never evicting active sessions).
    for (let i = 0; i < 10; i++) {
      store.set(`flood-${i}`, makeSnapshot(`flood-${i}`, [`orphan ${i}`]), { id: `dead-${i}` });
    }
    expect(store.size).toBe(4); // 3 active + at most 1 just-inserted stale entry
    expect(store.get("active-1").items.map((i) => i.text)).toEqual(["keep me 1"]);
    expect(store.get("active-2").items.map((i) => i.text)).toEqual(["keep me 2"]);
    expect(store.get("active-3").items.map((i) => i.text)).toEqual(["keep me 3"]);
    expect(store.get("flood-0")).toEqual(emptyPendingSteersSnapshot("flood-0"));

    // Once active-1 becomes inactive (e.g. crashed/leaked without clear), a subsequent write evicts it and notifies.
    activeAgents.delete("active-1");
    store.set("active-2", makeSnapshot("active-2", ["keep me 2", "more"]), owner2);
    expect(store.get("active-1")).toEqual(emptyPendingSteersSnapshot("active-1"));
    expect(active1Events.at(-1)).toEqual(emptyPendingSteersSnapshot("active-1"));
    expect(store.size).toBe(2); // active-2 + active-3 (flood-9 and active-1 evicted)
  });

  it("treats an entry as active (fail-safe) if isActive throws (#251)", () => {
    const store = new PendingSteerStore({
      maxEntries: 1,
      isActive: (agentId) => {
        if (agentId === "protected") throw new Error("transient lookup failure");
        return false;
      },
    });
    store.set("protected", makeSnapshot("protected", ["do not drop"]));
    store.set("other", makeSnapshot("other", ["new"]));
    expect(store.get("protected").items.map((i) => i.text)).toEqual(["do not drop"]);
    expect(store.get("other").items.map((i) => i.text)).toEqual(["new"]);
  });
});

describe("mux.steers.get RPC and mux.steers.subscribe subscription", () => {
  function setupRpcs(store: PendingSteerStore) {
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    const server: Pick<PluginServerContext, "handle"> = {
      handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
        rpcHandlers.set(contract.name, handler);
      }) as PluginServerContext["handle"],
    };
    const stop = registerManagementRpcs(server, {
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [makeFakeAdapter()],
      pendingSteers: store,
    });
    return { rpcHandlers, stop };
  }

  it("serves mux.steers.get snapshots for empty and populated agents", async () => {
    const store = new PendingSteerStore();
    const { rpcHandlers, stop } = setupRpcs(store);
    try {
      const getHandler = rpcHandlers.get(muxPendingSteersRpc.name)!;
      expect(getHandler).toBeTypeOf("function");

      const empty = muxPendingSteersRpc.output.parse(await getHandler({ agentId: "agent-1" }, callerPaseo()));
      expect(empty).toEqual(emptyPendingSteersSnapshot("agent-1"));

      const snap = makeSnapshot("agent-1", ["queued follow-up"]);
      store.set("agent-1", snap);
      const live = muxPendingSteersRpc.output.parse(await getHandler({ agentId: "agent-1" }, callerPaseo()));
      expect(live).toEqual(snap);

      store.clear("agent-1");
      const cleared = muxPendingSteersRpc.output.parse(await getHandler({ agentId: "agent-1" }, callerPaseo()));
      expect(cleared).toEqual(emptyPendingSteersSnapshot("agent-1"));
    } finally {
      stop();
    }
  });

  it("serves mux.steers.subscribe: returns void, pushes initial snapshot, streams live updates, and cleans up on abort", async () => {
    const store = new PendingSteerStore();
    const initialSnap = makeSnapshot("agent-sub", ["first steer"]);
    store.set("agent-sub", initialSnap);

    const { rpcHandlers, stop } = setupRpcs(store);
    try {
      const subHandler = rpcHandlers.get(muxPendingSteersSub.name)!;
      expect(subHandler).toBeTypeOf("function");

      const controller = new AbortController();
      const pushed: PendingSteersSnapshot[] = [];
      const push = vi.fn(async (event: PendingSteersSnapshot) => {
        pushed.push(muxPendingSteersSub.event.parse(event));
      });
      const subContext = {
        paseo: callerPaseo().paseo as unknown as PluginSubscriptionContext["paseo"],
        push,
        signal: controller.signal,
      } satisfies PluginSubscriptionContext<PendingSteersSnapshot>;

      // Must return void synchronously so Paseo acknowledges and keeps the subscription open until abort.
      const ret = subHandler({ agentId: "agent-sub" }, subContext);
      expect(ret).toBeUndefined();

      await flushMicrotasks();
      expect(pushed).toEqual([initialSnap]);

      // Live update pushes immediately
      const secondSnap = makeSnapshot("agent-sub", ["first steer", "second steer"]);
      store.set("agent-sub", secondSnap);
      await flushMicrotasks();
      expect(pushed).toEqual([initialSnap, secondSnap]);

      // Clearing pushes empty snapshot
      store.clear("agent-sub");
      await flushMicrotasks();
      expect(pushed).toEqual([initialSnap, secondSnap, emptyPendingSteersSnapshot("agent-sub")]);

      // Aborting stops further pushes
      controller.abort();
      store.set("agent-sub", makeSnapshot("agent-sub", ["after abort"]));
      await flushMicrotasks();
      expect(pushed).toHaveLength(3);
    } finally {
      stop();
    }
  });

  it("does not push if signal is already aborted or after plugin stop()", async () => {
    const store = new PendingSteerStore();
    const { rpcHandlers, stop } = setupRpcs(store);
    const subHandler = rpcHandlers.get(muxPendingSteersSub.name)!;

    // Pre-aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    const prePush = vi.fn(async () => {});
    subHandler({ agentId: "agent-1" }, { ...callerPaseo(), push: prePush, signal: preAborted.signal });
    await flushMicrotasks();
    expect(prePush).not.toHaveBeenCalled();

    // Active subscription torn down on plugin stop()
    const liveController = new AbortController();
    const livePush = vi.fn(async () => {});
    subHandler({ agentId: "agent-2" }, { ...callerPaseo(), push: livePush, signal: liveController.signal });
    await flushMicrotasks();
    expect(livePush).toHaveBeenCalledTimes(1);

    stop();
    store.set("agent-2", makeSnapshot("agent-2", ["after stop"]));
    await flushMicrotasks();
    expect(livePush).toHaveBeenCalledTimes(1);
  });

  describe("access of the caller", () => {
    const RETRIES_MS = STEERS_ACCESS_RETRY_MS.reduce((sum, ms) => sum + ms, 0);
    const secret = makeSnapshot("agent-1", ["secret follow-up"]);
    const later = makeSnapshot("agent-1", ["secret follow-up", "another secret"]);
    const failed = () => { throw new Error("Timeout waiting for message"); };
    let stop: (() => void) | undefined;

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => {
      stop?.();
      vi.useRealTimers();
    });

    function subscribe(read?: Parameters<typeof callerPaseo>[0]) {
      const store = new PendingSteerStore();
      store.set("agent-1", secret);
      const rpcs = setupRpcs(store);
      stop = rpcs.stop;
      const caller = callerPaseo(read);
      const pushed: PendingSteersSnapshot[] = [];
      const controller = new AbortController();
      rpcs.rpcHandlers.get(muxPendingSteersSub.name)!({ agentId: "agent-1" }, {
        paseo: caller.paseo,
        push: async (event: PendingSteersSnapshot) => { pushed.push(event); },
        signal: controller.signal,
      });
      const get = async () => rpcs.rpcHandlers.get(muxPendingSteersRpc.name)!({ agentId: "agent-1" }, caller);
      return { store, pushed, controller, refresh: caller.refresh, get };
    }
    const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

    it.each<[string, (id: string) => unknown]>([
      ["the chat is outside the account's projects", outsideScope],
      ["there is no such chat", () => null],
      ["Paseo cannot be asked", failed],
      ["Paseo does not answer", () => new Promise(() => {})],
    ])("gives no text when %s", async (_name, read) => {
      const sub = subscribe(read);
      const refused = expect(sub.get()).rejects.toThrow(CHAT_ACCESS_REFUSAL);
      await settle(5_000 * 4 + RETRIES_MS);
      await refused;
      sub.store.set("agent-1", later);
      await settle(5_000 * 4 + RETRIES_MS);
      sub.store.clear("agent-1");
      await settle(5_000 * 4 + RETRIES_MS);
      expect(sub.pushed).toEqual([]);
    });

    it("tries again after a failed check", async () => {
      let answers = false;
      const sub = subscribe((id) => (answers ? { agent: { id } } : failed()));
      await settle();
      expect(sub.pushed).toEqual([]);
      answers = true;
      await settle(STEERS_ACCESS_RETRY_MS[0]);
      expect(sub.pushed).toEqual([secret]);
    });

    it("stops trying after the last retry and starts over at the next queue change", async () => {
      let answers = false;
      const sub = subscribe((id) => (answers ? { agent: { id } } : failed()));
      await settle(RETRIES_MS * 3);
      expect(sub.refresh).toHaveBeenCalledTimes(STEERS_ACCESS_RETRY_MS.length + 1);
      answers = true;
      sub.store.set("agent-1", later);
      await settle();
      expect(sub.pushed).toEqual([later]);
    });

    it("pushes nothing before the check passes, then what changed meanwhile", async () => {
      let pass!: () => void;
      const gate = new Promise<void>((resolve) => { pass = resolve; });
      const sub = subscribe(async (id) => { await gate; return { agent: { id } }; });
      await settle();
      sub.store.set("agent-1", later);
      await settle();
      expect(sub.pushed).toEqual([]);
      pass();
      await settle();
      expect(sub.pushed).toEqual([later]);
    });

    it("drops the subscription when it is aborted during the check", async () => {
      let pass!: () => void;
      const gate = new Promise<void>((resolve) => { pass = resolve; });
      const sub = subscribe(async (id) => { await gate; return { agent: { id } }; });
      await settle();
      sub.controller.abort();
      pass();
      await settle();
      sub.store.set("agent-1", later);
      await settle(RETRIES_MS);
      expect(sub.pushed).toEqual([]);
      expect(sub.refresh).toHaveBeenCalledTimes(1);
    });

    it("sends no further text once the account can no longer open the chat", async () => {
      let allowed = true;
      const sub = subscribe((id) => (allowed ? { agent: { id } } : outsideScope(id)));
      await settle();
      expect(sub.pushed).toEqual([secret]);
      allowed = false;
      sub.store.set("agent-1", later);
      await settle(RETRIES_MS);
      expect(sub.pushed).toEqual([secret]);
    });
  });
});
