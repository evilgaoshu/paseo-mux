import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MetadataMirror, METADATA_MAX_FAILURES } from "../server/metadata-mirror.js";
import type { AgentMetadataPatch, PaseoSessionApi } from "../server/host.js";
import { MUX_METADATA_KEY, type MuxAgentMetadata } from "../shared/contracts.js";

const ACTIVE: MuxAgentMetadata = {
  version: 1,
  backend: "tmux",
  terminalId: "tmux:%1",
  paneId: "tmux:%1",
  workspaceId: "tmux:ws:$0",
  harness: "claude",
  outcome: "active",
  sessionRef: null,
};
const READONLY: MuxAgentMetadata = { ...ACTIVE, outcome: "readonly" };

function fakeHost(behaviour: { reject?: () => Error | null; withSetMetadata?: boolean } = {}) {
  const calls: AgentMetadataPatch[] = [];
  const paseo: PaseoSessionApi = {
    agents: {
      ref: () => ({
        respondToPermission: async () => {},
        ...(behaviour.withSetMetadata === false ? {} : {
          setMetadata: async (patch: AgentMetadataPatch) => {
            calls.push(patch);
            const error = behaviour.reject?.() ?? null;
            if (error) throw error;
          },
        }),
      }),
    },
  };
  return { paseo, calls };
}

const outcomes = (calls: AgentMetadataPatch[]) => calls.map((patch) => (patch[MUX_METADATA_KEY] as MuxAgentMetadata).outcome);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("MetadataMirror", () => {
  it("stops retrying a payload the host keeps rejecting, and never re-sends it on identical updates", async () => {
    const warn = vi.fn();
    const host = fakeHost({ reject: () => new Error("no entity metadata") });
    const mirror = new MetadataMirror({ agentId: () => "a1", getPaseo: () => host.paseo, retryBaseMs: 10, warn });
    mirror.update(ACTIVE);
    for (let i = 0; i < 20; i++) {
      mirror.update(ACTIVE);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(host.calls).toHaveLength(METADATA_MAX_FAILURES);
    expect(warn).toHaveBeenCalledTimes(1);
    // A changed payload (a freeze) gets a fresh, prompt attempt.
    mirror.update(READONLY);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes(host.calls).at(-1)).toBe("readonly");
  });

  it("dedups identical updates once written", async () => {
    const host = fakeHost();
    const mirror = new MetadataMirror({ agentId: () => "a1", getPaseo: () => host.paseo });
    mirror.update(ACTIVE);
    await vi.advanceTimersByTimeAsync(0);
    mirror.update({ ...ACTIVE });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.calls).toHaveLength(1);
  });

  it("keeps the newest payload when a write is in flight", async () => {
    const host = fakeHost();
    const mirror = new MetadataMirror({ agentId: () => "a1", getPaseo: () => host.paseo });
    mirror.update(ACTIVE);
    mirror.update(READONLY);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes(host.calls)).toEqual(["active", "readonly"]);
  });

  it("waits for a paseo handle without sending anything, then writes the latest payload", async () => {
    const host = fakeHost();
    let paseo: PaseoSessionApi | null = null;
    const mirror = new MetadataMirror({ agentId: () => "a1", getPaseo: () => paseo, retryBaseMs: 10 });
    mirror.update(ACTIVE);
    mirror.update(READONLY);
    await vi.advanceTimersByTimeAsync(100);
    expect(host.calls).toHaveLength(0);
    paseo = host.paseo;
    await vi.advanceTimersByTimeAsync(200);
    expect(outcomes(host.calls)).toEqual(["readonly"]);
  });

  it("disables itself on a host whose agent handle has no setMetadata", async () => {
    const host = fakeHost({ withSetMetadata: false });
    const getPaseo = vi.fn(() => host.paseo);
    const mirror = new MetadataMirror({ agentId: () => "a1", getPaseo, retryBaseMs: 10 });
    mirror.update(ACTIVE);
    mirror.update(READONLY);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getPaseo).toHaveBeenCalledTimes(1);
  });

  it("after close, gives a pending readonly payload one final attempt and drops a pending active one", async () => {
    let fail = true;
    const host = fakeHost({ reject: () => (fail ? new Error("transient") : null) });
    const mirror = new MetadataMirror({ agentId: () => "a1", getPaseo: () => host.paseo, retryBaseMs: 10_000, warn: () => {} });
    mirror.update(READONLY);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.calls).toHaveLength(1);
    fail = false;
    mirror.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes(host.calls)).toEqual(["readonly", "readonly"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.calls).toHaveLength(2);

    const other = fakeHost({ reject: () => new Error("transient") });
    const activeMirror = new MetadataMirror({ agentId: () => "a2", getPaseo: () => other.paseo, retryBaseMs: 10_000, warn: () => {} });
    activeMirror.update(ACTIVE);
    await vi.advanceTimersByTimeAsync(0);
    activeMirror.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(other.calls).toHaveLength(1);
  });

  it("flush() waits for in-flight and chained updates, never hangs on retries/missing paseo/abort/timeout (#532)", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let callCount = 0;
    const calls: AgentMetadataPatch[] = [];
    const paseo: PaseoSessionApi = {
      agents: {
        ref: () => ({
          respondToPermission: async () => {},
          setMetadata: async (patch: AgentMetadataPatch) => {
            calls.push(patch);
            const idx = ++callCount;
            if (idx === 1) {
              await new Promise<void>((resolve) => { releaseFirst = resolve; });
            } else if (idx === 2) {
              await new Promise<void>((resolve) => { releaseSecond = resolve; });
            }
          },
        }),
      },
    };
    const mirror = new MetadataMirror({ agentId: () => "a1", getPaseo: () => paseo });

    // Idle flush resolves immediately.
    await mirror.flush();

    // Flush waits for both in-flight ACTIVE and queued READONLY.
    mirror.update(ACTIVE);
    mirror.update(READONLY);
    let flushed = false;
    const flushPromise = mirror.flush({ timeoutMs: 10_000 }).then(() => { flushed = true; });
    await Promise.resolve();
    expect(flushed).toBe(false);

    releaseFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(flushed).toBe(false);

    releaseSecond();
    await flushPromise;
    expect(flushed).toBe(true);
    expect(outcomes(calls)).toEqual(["active", "readonly"]);

    // Missing paseo handle (waiting on timer, nothing in flight) resolves immediately.
    const noHostMirror = new MetadataMirror({ agentId: () => "a2", getPaseo: () => null, retryBaseMs: 10_000 });
    noHostMirror.update(ACTIVE);
    await noHostMirror.flush();

    // Failed write (scheduled on retry timer) resolves promptly without waiting for backoff.
    const failHost = fakeHost({ reject: () => new Error("transient") });
    const failMirror = new MetadataMirror({
      agentId: () => "a3",
      getPaseo: () => failHost.paseo,
      retryBaseMs: 10_000,
      warn: () => {},
    });
    failMirror.update(ACTIVE);
    await failMirror.flush();
    expect(failHost.calls).toHaveLength(1);

    // Abort signal and timeout both bound a stalled write cleanly.
    const stalledPaseo: PaseoSessionApi = {
      agents: {
        ref: () => ({
          respondToPermission: async () => {},
          setMetadata: () => new Promise<void>(() => {}),
        }),
      },
    };
    const stalledMirror = new MetadataMirror({ agentId: () => "a4", getPaseo: () => stalledPaseo });
    stalledMirror.update(ACTIVE);
    const ac = new AbortController();
    const abortedFlush = stalledMirror.flush({ signal: ac.signal, timeoutMs: 60_000 });
    ac.abort();
    await abortedFlush;

    let timedOut = false;
    const timeoutFlush = stalledMirror.flush({ timeoutMs: 50 }).then(() => { timedOut = true; });
    await vi.advanceTimersByTimeAsync(49);
    expect(timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await timeoutFlush;
    expect(timedOut).toBe(true);
  });
});
