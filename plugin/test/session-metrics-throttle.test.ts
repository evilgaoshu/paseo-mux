import { homedir } from "node:os";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessHostContext, QuotaSnapshot, TranscriptSnapshot } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { PASSIVE_QUOTA_READ_INTERVAL_MS } from "../server/session-telemetry.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

type Metric = { label: string; value: string; tone?: string };

const NOW = Date.parse("2026-12-10T08:00:00Z");
const sessions: MuxHarnessSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

/** No reset times, so the formatted rows do not depend on the wall clock. */
function quota(fiveHourUsedPct: number): QuotaSnapshot {
  return { fiveHour: { usedPercent: fiveHourUsedPct }, weekly: { usedPercent: 10 } };
}

function snap(usedTokens: number): TranscriptSnapshot {
  return {
    items: [],
    timestamps: {},
    chainHead: null,
    chainIds: [],
    turnState: "working",
    model: "anthropic/claude-opus-4-6",
    usage: { contextWindowUsedTokens: usedTokens, contextWindowMaxTokens: 200_000 },
    extendsPrevious: () => true,
  };
}

function harness(
  readQuota: (ctx: { snapshot: TranscriptSnapshot | null; host?: HarnessHostContext }) => Promise<QuotaSnapshot | null>,
  options?: { host?: HarnessHostContext },
) {
  let clock = NOW;
  const events: ProviderEvent[] = [];
  const adapter = { ...makeFakeAdapter(), readQuota: vi.fn(readQuota) };
  const session = new MuxHarnessSession(
    "s-metrics-throttle",
    { harness: adapter.id, terminalId: "hc:t1", agentName: "demo", sessionRef: { kind: "id", value: "ref-1" }, cwd: "/repo", submittedMessages: {} },
    {
      adapter,
      listAgents: async () => [],
      request: mockBackendRequest(async () => ({})),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
      negotiatedCapabilities: ["session.metrics"],
      now: () => clock,
      ...(options?.host ? { host: options.host } : {}),
    },
  );
  sessions.push(session);
  const metrics = () =>
    events
      .filter((event) => (event as { type: string }).type === "session.metrics")
      .map((event) => (event as unknown as { metrics: Metric[] }).metrics);
  return {
    session,
    readQuota: adapter.readQuota,
    metrics,
    advance(ms: number) {
      clock += ms;
    },
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const value = (rows: Metric[], label: string) => rows.find((row) => row.label === label)?.value;

describe("session.metrics quota throttle", () => {
  it("emits one metrics event per streamed change and reads quota from disk at most once per interval", async () => {
    let current = quota(30);
    const h = harness(async () => current);

    h.session.publishSnapshotTelemetry(snap(50_000));
    await flush();
    // First publish: base rows at once, then the first passive read adds the quota rows.
    expect(h.metrics()).toHaveLength(2);
    expect(value(h.metrics()[1]!, "5h limit")).toBeDefined();
    expect(h.readQuota).toHaveBeenCalledTimes(1);

    // Streaming: each new context size is one event that already carries the last quota rows; no disk read.
    for (let i = 1; i <= 5; i++) {
      h.advance(1_000);
      h.session.publishSnapshotTelemetry(snap(50_000 + i * 1_000));
      await flush();
    }
    expect(h.metrics()).toHaveLength(7);
    expect(h.metrics().slice(2).every((rows) => value(rows, "5h limit") !== undefined)).toBe(true);
    expect(h.readQuota).toHaveBeenCalledTimes(1);

    // Same snapshot again: nothing changed, nothing emitted.
    h.session.publishSnapshotTelemetry(snap(55_000));
    await flush();
    expect(h.metrics()).toHaveLength(7);

    // After the interval the next snapshot reads again, and a changed quota is one more event.
    current = quota(45);
    h.advance(PASSIVE_QUOTA_READ_INTERVAL_MS);
    h.session.publishSnapshotTelemetry(snap(60_000));
    await flush();
    expect(h.readQuota).toHaveBeenCalledTimes(2);
    expect(h.metrics()).toHaveLength(9);
    expect(value(h.metrics()[8]!, "5h limit")).toContain("55% left");
    expect(value(h.metrics()[8]!, "Context")).toBe(value(h.metrics()[7]!, "Context"));
  });

  it("keeps one read in flight and lands its rows on the newest base metrics", async () => {
    let resolveRead: (value: QuotaSnapshot | null) => void = () => {};
    const h = harness(() => new Promise((resolve) => { resolveRead = resolve; }));
    h.session.publishSnapshotTelemetry(snap(10_000));
    h.session.publishSnapshotTelemetry(snap(20_000));
    await flush();
    expect(h.readQuota).toHaveBeenCalledTimes(1);
    resolveRead(quota(70));
    await flush();
    const last = h.metrics().at(-1)!;
    expect(value(last, "Context")).toContain("20.0k");
    expect(value(last, "5h limit")).toContain("30% left");
  });

  it("reads at once on a manual refresh and falls back to the hint when the read fails", async () => {
    let fail = false;
    const h = harness(async () => {
      if (fail) throw new Error("unreadable cache");
      return quota(30);
    });
    h.session.state.snapshot = snap(10_000);
    h.session.publishSnapshotTelemetry(h.session.state.snapshot);
    await flush();
    expect(h.readQuota).toHaveBeenCalledTimes(1);
    fail = true;
    h.session.refreshQuotaMetrics();
    await flush();
    expect(h.readQuota).toHaveBeenCalledTimes(2);
    expect(value(h.metrics().at(-1)!, "5h limit")).toBeUndefined();
  });

  it("never applies a read that lands after the session closed", async () => {
    let resolveRead: (value: QuotaSnapshot | null) => void = () => {};
    const h = harness(() => new Promise((resolve) => { resolveRead = resolve; }));
    h.session.publishSnapshotTelemetry(snap(10_000));
    await flush();
    expect(h.readQuota).toHaveBeenCalledTimes(1);
    const before = h.metrics().length;
    h.session.close();
    resolveRead(quota(70));
    await flush();
    expect(h.metrics()).toHaveLength(before);
  });

  it("forwards injected deps.host to adapter.readQuota instead of os.homedir()/process.env", async () => {
    const customHost: HarnessHostContext = {
      home: "/sandbox/custom-quota-home",
      env: { XDG_STATE_HOME: "/sandbox/custom-state", PASEO_TEST_HOST: "quota-injected" },
    };
    const seenHosts: Array<HarnessHostContext | undefined> = [];
    const h = harness(
      async ({ host }) => {
        seenHosts.push(host);
        return quota(25);
      },
      { host: customHost },
    );

    const snapshot = snap(12_000);
    h.session.state.snapshot = snapshot;
    h.session.publishSnapshotTelemetry(snapshot);
    await flush();

    expect(seenHosts).toHaveLength(1);
    expect(seenHosts[0]).toBe(customHost);
    expect(seenHosts[0]?.home).not.toBe(homedir());
    expect(seenHosts[0]?.env).not.toBe(process.env);

    // Forced manual refresh also forwards the injected host.
    h.session.refreshQuotaMetrics();
    await flush();
    expect(seenHosts).toHaveLength(2);
    expect(seenHosts[1]).toBe(customHost);
  });

  it("falls back to os.homedir() and process.env for adapter.readQuota when deps.host is omitted", async () => {
    const seenHosts: Array<HarnessHostContext | undefined> = [];
    const h = harness(async ({ host }) => {
      seenHosts.push(host);
      return quota(15);
    });

    h.session.publishSnapshotTelemetry(snap(8_000));
    await flush();

    expect(seenHosts).toHaveLength(1);
    expect(seenHosts[0]).toEqual({ home: homedir(), env: process.env });
  });

  it("marks a context size estimated after a compaction and drops the row when the size is unknown", async () => {
    const h = harness(async () => null);
    const publish = async (usage: TranscriptSnapshot["usage"]) => {
      h.session.publishSnapshotTelemetry({ ...snap(0), usage });
      await flush();
      return value(h.metrics().at(-1)!, "Context");
    };

    expect(await publish({ contextWindowUsedTokens: 150_000, contextWindowMaxTokens: 200_000 })).toBe("150k / 200k (75%)");
    expect(await publish({ contextWindowUsedTokens: 50_000, contextWindowUsedEstimated: true, contextWindowMaxTokens: 200_000 }))
      .toBe("~50.0k / 200k (25%)");
    expect(await publish({ contextWindowUsedTokens: 50_000, contextWindowUsedEstimated: true })).toMatch(/^~50\.0k/);
    expect(await publish({ inputTokens: 1_000 })).toBeUndefined();
  });
});
