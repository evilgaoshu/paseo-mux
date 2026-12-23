import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MetadataMirror, METADATA_MAX_FAILURES } from "../server/metadata-mirror.js";
import { PaseoHost, type AgentMetadataPatch, type PaseoSessionApi } from "../server/host.js";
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

  it("stays quiet on 'Daemon client closed' only when caused by plugin shutdown, never while running (#565)", async () => {
    // 1. In-flight write rejected by Paseo's daemonClient.close() after PaseoHost.dispose() during plugin shutdown:
    //    matches the real shutdown order (closeAllAgents -> session.close -> contribute cleanup -> daemonClient.close).
    let rejectShutdownWrite!: (error: Error) => void;
    const shutdownCalls: AgentMetadataPatch[] = [];
    const shutdownHost = new PaseoHost();
    shutdownHost.capture({
      agents: {
        ref: () => ({
          respondToPermission: async () => {},
          setMetadata: (patch: AgentMetadataPatch) => {
            shutdownCalls.push(patch);
            return new Promise<void>((_resolve, reject) => { rejectShutdownWrite = reject; });
          },
        }),
      },
    });
    const shutdownWarn = vi.fn();
    const shutdownMirror = new MetadataMirror({
      agentId: () => "a-shutdown",
      getPaseo: () => shutdownHost.get(),
      retryBaseMs: 10,
      warn: shutdownWarn,
    });
    shutdownMirror.update(ACTIVE);
    shutdownMirror.update(READONLY);
    shutdownMirror.close();
    shutdownHost.dispose();
    rejectShutdownWrite(new Error("Daemon client closed"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shutdownWarn).not.toHaveBeenCalled();
    expect(shutdownCalls).toHaveLength(1);

    // 2. Same 'Daemon client closed' error while the plugin is still running (even after a single session closes):
    //    MUST still warn so unexpected disconnects are never hidden.
    const runningHost = new PaseoHost();
    const runningFake = fakeHost({ reject: () => new Error("Daemon client closed") });
    runningHost.capture(runningFake.paseo);
    const runningWarn = vi.fn();
    const runningMirror = new MetadataMirror({
      agentId: () => "a-running",
      getPaseo: () => runningHost.get(),
      retryBaseMs: 10,
      warn: runningWarn,
    });
    runningMirror.update(ACTIVE);
    await vi.advanceTimersByTimeAsync(0);
    expect(runningWarn).toHaveBeenCalledTimes(1);
    expect(runningWarn.mock.calls[0]?.[0]).toContain("Daemon client closed");

    let rejectClosedSessionWrite!: (error: Error) => void;
    const closedSessionHost = new PaseoHost();
    closedSessionHost.capture({
      agents: {
        ref: () => ({
          respondToPermission: async () => {},
          setMetadata: () => new Promise<void>((_resolve, reject) => { rejectClosedSessionWrite = reject; }),
        }),
      },
    });
    const closedSessionWarn = vi.fn();
    const closedSessionMirror = new MetadataMirror({
      agentId: () => "a-session-close",
      getPaseo: () => closedSessionHost.get(),
      retryBaseMs: 10,
      warn: closedSessionWarn,
    });
    closedSessionMirror.update(READONLY);
    closedSessionMirror.close();
    rejectClosedSessionWrite(new Error("Daemon client closed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(closedSessionWarn).toHaveBeenCalledTimes(1);

    // 3. Unrelated errors during plugin shutdown still warn (only 'Daemon client closed' is silenced).
    let rejectOtherWrite!: (error: Error) => void;
    const otherHost = new PaseoHost();
    otherHost.capture({
      agents: {
        ref: () => ({
          respondToPermission: async () => {},
          setMetadata: () => new Promise<void>((_resolve, reject) => { rejectOtherWrite = reject; }),
        }),
      },
    });
    const otherWarn = vi.fn();
    const otherMirror = new MetadataMirror({
      agentId: () => "a-other-err",
      getPaseo: () => otherHost.get(),
      retryBaseMs: 10,
      warn: otherWarn,
    });
    otherMirror.update(ACTIVE);
    otherHost.dispose();
    rejectOtherWrite(new Error("no entity metadata"));
    await vi.advanceTimersByTimeAsync(0);
    expect(otherWarn).toHaveBeenCalledTimes(1);
    expect(otherWarn.mock.calls[0]?.[0]).toContain("no entity metadata");

    // 4. Explicit isShuttingDown() dep also silences 'Daemon client closed' even without clearing getPaseo.
    let shuttingDown = false;
    let rejectExplicitWrite!: (error: Error) => void;
    const explicitWarn = vi.fn();
    const explicitMirror = new MetadataMirror({
      agentId: () => "a-explicit",
      getPaseo: () => ({
        agents: {
          ref: () => ({
            respondToPermission: async () => {},
            setMetadata: () => new Promise<void>((_resolve, reject) => { rejectExplicitWrite = reject; }),
          }),
        },
      }),
      isShuttingDown: () => shuttingDown,
      retryBaseMs: 10,
      warn: explicitWarn,
    });
    explicitMirror.update(ACTIVE);
    shuttingDown = true;
    rejectExplicitWrite(new Error("Daemon client closed"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(explicitWarn).not.toHaveBeenCalled();
  });
});
