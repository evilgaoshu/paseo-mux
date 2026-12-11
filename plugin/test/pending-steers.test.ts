import { describe, expect, it, vi } from "vitest";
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
import { PendingSteerStore } from "../server/pending-steers.js";
import { registerManagementRpcs } from "../server/rpc.js";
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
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

      const empty = muxPendingSteersRpc.output.parse(await getHandler({ agentId: "agent-1" }, {}));
      expect(empty).toEqual(emptyPendingSteersSnapshot("agent-1"));

      const snap = makeSnapshot("agent-1", ["queued follow-up"]);
      store.set("agent-1", snap);
      const live = muxPendingSteersRpc.output.parse(await getHandler({ agentId: "agent-1" }, {}));
      expect(live).toEqual(snap);

      store.clear("agent-1");
      const cleared = muxPendingSteersRpc.output.parse(await getHandler({ agentId: "agent-1" }, {}));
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
        paseo: {} as PluginSubscriptionContext["paseo"],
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
    subHandler({ agentId: "agent-1" }, { paseo: {}, push: prePush, signal: preAborted.signal });
    await flushMicrotasks();
    expect(prePush).not.toHaveBeenCalled();

    // Active subscription torn down on plugin stop()
    const liveController = new AbortController();
    const livePush = vi.fn(async () => {});
    subHandler({ agentId: "agent-2" }, { paseo: {}, push: livePush, signal: liveController.signal });
    await flushMicrotasks();
    expect(livePush).toHaveBeenCalledTimes(1);

    stop();
    store.set("agent-2", makeSnapshot("agent-2", ["after stop"]));
    await flushMicrotasks();
    expect(livePush).toHaveBeenCalledTimes(1);
  });
});
