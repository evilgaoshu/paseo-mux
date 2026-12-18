import { describe, expect, it } from "vitest";
import { RexBlockRegistry } from "../server/rex/core.js";
import { toRexPaneId } from "../server/rex/ids.js";

const LOCAL_A = toRexPaneId("block:a");
const LOCAL_B = toRexPaneId("block:b");
const LOCAL_C = toRexPaneId("block:c");

describe("RexBlockRegistry.blockStates lifecycle", () => {
  it("evicts the status counters of blocks that left the snapshot", () => {
    const registry = new RexBlockRegistry();
    registry.blockStates.observe(LOCAL_A, "idle");
    registry.blockStates.observe(LOCAL_B, "working");
    registry.customNames.set(LOCAL_B, "gone");
    registry.revisionByBlock.set(LOCAL_B, 3);

    registry.prune(new Set([LOCAL_A]));

    expect([...registry.blockStates.keys()]).toEqual([LOCAL_A]);
    expect(registry.customNames.has(LOCAL_B)).toBe(false);
    expect(registry.revisionByBlock.has(LOCAL_B)).toBe(false);
  });

  it("stays bounded over a long session of short-lived blocks", () => {
    const registry = new RexBlockRegistry();
    for (let i = 0; i < 500; i += 1) {
      const paneId = toRexPaneId(`block:tmp-${i}`);
      registry.blockStates.recordLaunch(paneId);
      registry.blockStates.observe(paneId, "working");
      registry.blockStates.observe(paneId, "idle");
      registry.prune(new Set([LOCAL_A]));
    }
    expect(registry.blockStates.size).toBe(0);
  });

  it("keeps a live block's counters and write epoch across reconciling snapshots", () => {
    const registry = new RexBlockRegistry();
    const live = new Set([LOCAL_A]);
    expect(registry.blockStates.observe(LOCAL_A, "idle")).toMatchObject({ stateChangeSeq: 1, completionSeq: null });
    registry.prune(live);
    expect(registry.blockStates.observe(LOCAL_A, "working")).toMatchObject({ stateChangeSeq: 2, completionSeq: null });
    registry.prune(live);
    expect(registry.blockStates.observe(LOCAL_A, "idle")).toMatchObject({ stateChangeSeq: 3, completionSeq: 3 });

    // An inspection that started before a local write must still be refused after a reconcile in between.
    const staleEpoch = registry.blockStates.writeEpochOf(LOCAL_A);
    const prompted = registry.blockStates.recordPromptSubmitted(LOCAL_A);
    registry.prune(live);
    expect(registry.blockStates.observe(LOCAL_A, "done", staleEpoch)).toEqual(prompted);
    expect(prompted).toMatchObject({ stateChangeSeq: 4, completionSeq: 3 });
  });

  it("never lets an evicted block id that comes back regress its state_change_seq", () => {
    const registry = new RexBlockRegistry();
    registry.blockStates.observe(LOCAL_A, "idle");
    registry.blockStates.observe(LOCAL_A, "working");
    registry.blockStates.observe(LOCAL_A, "idle");
    expect(registry.blockStates.observe(LOCAL_A, "working")).toMatchObject({ stateChangeSeq: 4, completionSeq: 3 });

    registry.prune(new Set());
    expect(registry.blockStates.size).toBe(0);

    // The returning block starts above everything it reported before; its completion counter starts over.
    expect(registry.blockStates.observe(LOCAL_A, "idle")).toMatchObject({ stateChangeSeq: 5, completionSeq: null });
    expect(registry.blockStates.recordLaunch(LOCAL_B).stateChangeSeq).toBe(5);
  });

  it("does not reuse a write epoch for an entry re-created after eviction", () => {
    const registry = new RexBlockRegistry();
    registry.blockStates.recordLaunch(LOCAL_A);
    const staleEpoch = registry.blockStates.writeEpochOf(LOCAL_A);
    registry.prune(new Set());

    const relaunched = registry.blockStates.recordLaunch(LOCAL_A);
    expect(relaunched.writeEpoch).not.toBe(staleEpoch);
    expect(registry.blockStates.observe(LOCAL_A, "idle", staleEpoch)).toEqual(relaunched);
  });

  it("clears every block's state on dispose", () => {
    const registry = new RexBlockRegistry();
    registry.blockStates.observe(LOCAL_A, "working");
    registry.blockStates.recordLaunch(LOCAL_C);
    registry.customNames.set(LOCAL_A, "name");
    registry.revisionByBlock.set(LOCAL_A, 2);
    registry.pendingLaunches.set(LOCAL_C, { name: "n", kind: "claude", startedAt: Date.now() });

    registry.clear();

    expect(registry.blockStates.size).toBe(0);
    expect(registry.blockStates.writeEpochOf(LOCAL_A)).toBe(0);
    expect(registry.customNames.size).toBe(0);
    expect(registry.revisionByBlock.size).toBe(0);
    expect(registry.pendingLaunches.size).toBe(0);
  });
});
