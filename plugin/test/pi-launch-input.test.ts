import { describe, expect, it } from "vitest";
import { awaitPiLaunchedInput, type PiLaunchInputDeps } from "../server/harness/pi/launch-input.js";

function deps(overrides: Partial<PiLaunchInputDeps> & { reachableAfter?: number } = {}) {
  let clock = 0;
  const probes: number[] = [];
  const reachableAfter = overrides.reachableAfter ?? Number.POSITIVE_INFINITY;
  const base: PiLaunchInputDeps = {
    companionState: async () => "current",
    reachable: async (pid) => {
      probes.push(pid);
      return clock >= reachableAfter;
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 15_000,
  };
  return { deps: { ...base, ...overrides }, probes, elapsed: () => clock };
}

describe("awaitPiLaunchedInput", () => {
  it("returns as soon as the launched Pi's companion socket is reachable", async () => {
    const t = deps({ reachableAfter: 1_000 });
    await awaitPiLaunchedInput(4242, new AbortController().signal, t.deps);
    expect(t.elapsed()).toBe(1_000);
    expect(new Set(t.probes)).toEqual(new Set([4242]));
  });

  it("does not wait at all when the current companion is not installed", async () => {
    for (const state of ["missing", "outdated", "foreign"]) {
      const t = deps({ companionState: async () => state });
      await awaitPiLaunchedInput(1, new AbortController().signal, t.deps);
      expect(t.probes).toEqual([]);
      expect(t.elapsed()).toBe(0);
    }
  });

  it("gives up at the deadline so binding falls back to degraded input as before", async () => {
    const t = deps();
    await awaitPiLaunchedInput(1, new AbortController().signal, t.deps);
    expect(t.elapsed()).toBeGreaterThanOrEqual(15_000);
    expect(t.elapsed()).toBeLessThan(15_400);
  });

  it("stops on abort and swallows probe failures", async () => {
    const controller = new AbortController();
    const t = deps({
      sleep: async () => {
        controller.abort();
      },
    });
    await awaitPiLaunchedInput(1, controller.signal, t.deps);
    expect(t.probes).toHaveLength(1);
    const failing = deps({
      reachable: async () => {
        throw new Error("socket dir unreadable");
      },
    });
    await expect(awaitPiLaunchedInput(1, new AbortController().signal, failing.deps)).resolves.toBeUndefined();
  });
});
