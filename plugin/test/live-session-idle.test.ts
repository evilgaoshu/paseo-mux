import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { HarnessAdapter, TranscriptSnapshot } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";

const timelineCounts = vi.hoisted(() => ({ diffTimeline: 0, hashItem: 0 }));

vi.mock("../server/timeline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/timeline.js")>();
  return {
    ...actual,
    diffTimeline: ((...args: Parameters<typeof actual.diffTimeline>) => {
      timelineCounts.diffTimeline++;
      return actual.diffTimeline(...args);
    }) as typeof actual.diffTimeline,
    hashItem: ((...args: Parameters<typeof actual.hashItem>) => {
      timelineCounts.hashItem++;
      return actual.hashItem(...args);
    }) as typeof actual.hashItem,
  };
});

const { bindingOf } = await import("../server/binding.js");
const { MuxHarnessSession } = await import("../server/session.js");
const { openJsonlTranscript, parseJsonlRecords } = await import("../server/harness/jsonl-tail.js");
const { openPiTranscript } = await import("../server/harness/pi/transcript-reader.js");
const { makeFakeAdapter } = await import("./fake-harness.js");

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-idle-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const sessions: InstanceType<typeof MuxHarnessSession>[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  vi.useRealTimers();
  timelineCounts.diffTimeline = 0;
  timelineCounts.hashItem = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-idle-1",
    pane_id: "pane-idle-1",
    agent: "fake",
    name: "idle-demo",
    agent_status: "idle",
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "idle-session-1" },
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function parseSimpleJsonl(lines: readonly string[], ctx: { updatedAt?: string }) {
  const records = parseJsonlRecords(lines);
  const items = records.map((rec) => ({
    id: `t:${rec.value.id}`,
    type: rec.value.role === "user" ? ("user_message" as const) : ("assistant_message" as const),
    text: String(rec.value.text ?? ""),
  }));
  const chainIds = records.map((rec) => String(rec.value.id));
  const last = records.at(-1);
  return {
    items,
    timestamps: {},
    updatedAt: ctx.updatedAt,
    model: "fake/model-1",
    usage: { inputTokens: 100, outputTokens: 50, contextWindowUsedTokens: 150, contextWindowMaxTokens: 100_000 },
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: last?.value.role === "user" ? ("working" as const) : ("idle" as const),
    lastTurnEnd: last?.value.role === "assistant" ? ("completed" as const) : undefined,
    lastTurnEndId: last?.value.role === "assistant" ? String(last.value.id) : undefined,
  };
}

// Captured before any test installs fake timers.
const realSetTimeout = globalThis.setTimeout;

/**
 * macOS FSEvents can replay the transcript writes made just before the reader's directory watcher started, which
 * triggers one extra reconcile after the test has baselined its counters. Let any replay land (in real time) and its
 * reconcile finish first. Linux inotify never replays past writes, so this is a no-op there.
 */
async function settleWatcherReplay(session: InstanceType<typeof MuxHarnessSession>): Promise<void> {
  if (process.platform !== "darwin") return;
  await new Promise<void>((resolve) => { realSetTimeout(resolve, 1000); });
  await session.live.reconcile();
}

async function openIdleSession(
  adapter: HarnessAdapter,
  agent: AgentInfo,
  extraDeps: { now?: () => number; pendingSteerIdleExpireMs?: number } = {},
) {
  const events: ProviderEvent[] = [];
  const listAgents = vi.fn(async () => [agent]);
  const session = new MuxHarnessSession("idle-s1", bindingOf(agent, adapter), {
    adapter,
    listAgents,
    ...extraDeps,
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/idle",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (event) => events.push(event),
    negotiatedCapabilities: ["session.metrics"],
  });
  sessions.push(session);
  const validateSpy = vi.spyOn(session, "validateAgent");
  const onSnapshotSpy = vi.spyOn(session, "onSnapshot");
  await session.open(sessionConfig, "skip");
  await session.live.reconcile();
  return { session, events, listAgents, validateSpy, onSnapshotSpy };
}

describe("LiveSession single tick and unchanged snapshot short-circuit (#18-1, #18-2)", () => {
  it("advancing 60s with an idle JSONL FileTail runs 2 validateAgent calls (30s fallback), 0 hashItem/diffTimeline calls, and one throttled readQuota", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mux-live-idle-jsonl-"));
    dirs.push(dir);
    const file = join(dir, "session.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({ id: "u1", role: "user", text: "hello" })}\n${JSON.stringify({ id: "a1", role: "assistant", text: "world" })}\n`,
    );
    const past = new Date(Date.now() - 60_000);
    await utimes(file, past, past);

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

    let usedPercent = 10;
    const readQuota = vi.fn(async () => ({
      fiveHour: { usedPercent, resetsAt: Date.now() + 3600_000 },
    }));
    let pendingReads = 0;
    let onReadDrained: (() => void) | null = null;
    const waitDrained = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      while (pendingReads > 0) {
        await new Promise<void>((resolve) => { onReadDrained = resolve; });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      resolveTranscript: async () => ({ path: file, nativeSessionKey: "idle-session-1" }),
      openTranscript: (locator) => {
        const inner = openJsonlTranscript({ path: locator.path, parseSnapshot: parseSimpleJsonl, pollMs: 2000 });
        return {
          ...inner,
          async snapshot(signal) {
            pendingReads++;
            try {
              return await inner.snapshot(signal);
            } finally {
              pendingReads--;
              if (pendingReads === 0) {
                const wake = onReadDrained;
                onReadDrained = null;
                wake?.();
              }
            }
          },
        };
      },
      readQuota,
    };

    const agent = makeAgent();
    const { session, events, validateSpy, onSnapshotSpy } = await openIdleSession(adapter, agent);

    // Initial live reconcile emitted initial telemetry/quota once without running diffTimeline.
    expect(onSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(readQuota).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === "session.usage")).toBe(true);
    expect(events.some((e) => (e as { type: string }).type === "session.metrics")).toBe(true);
    await settleWatcherReplay(session);
    await waitDrained();

    // Reset counters after initial open + reconcile settle.
    validateSpy.mockClear();
    onSnapshotSpy.mockClear();
    readQuota.mockClear();
    timelineCounts.diffTimeline = 0;
    timelineCounts.hashItem = 0;
    // The passive quota cache changes while this chat's transcript stays idle (e.g. another chat spent quota).
    usedPercent = 42;

    // Advance 60s in 2s steps, waiting for any in-flight snapshot I/O to finish after each tick so every
    // FileTail 2s poll and every LiveSession 30s fallback reconcile runs to completion.
    for (let elapsed = 0; elapsed < 60_000; elapsed += 2_000) {
      await vi.advanceTimersByTimeAsync(2_000);
      await waitDrained();
    }

    expect(validateSpy.mock.calls.length).toBe(2);
    expect(timelineCounts.hashItem).toBe(0);
    expect(timelineCounts.diffTimeline).toBe(0);
    expect(onSnapshotSpy).not.toHaveBeenCalled();
    // Quota is re-read at most once per IDLE_QUOTA_REFRESH_MS while the snapshot is unchanged, and the new value surfaces.
    expect(readQuota).toHaveBeenCalledTimes(1);
    await waitDrained();
    const lastMetrics = events.filter((e) => (e as { type: string }).type === "session.metrics").at(-1);
    expect(JSON.stringify(lastMetrics)).toContain("58% left");

    // Appending a real transcript entry still triggers diffTimeline and emits the new row.
    await appendFile(file, `${JSON.stringify({ id: "u2", role: "user", text: "follow up" })}\n`);
    await session.live.reconcile();
    expect(timelineCounts.diffTimeline).toBe(1);
    expect(onSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === "timeline.item" && e.item.id === "t:u2")).toBe(true);
  });

  it("advancing 60s with an idle Pi transcript runs 2 validateAgent calls (30s fallback) and 0 hashItem calls", async () => {
    // Pi's safePathState requires a canonical realpath without symlinks.
    const root = await realpath(new URL("../node_modules/", import.meta.url));
    const dir = await mkdtemp(join(root, "mux-live-idle-pi-"));
    dirs.push(dir);
    const file = join(dir, "session.jsonl");
    const chat = await readFile(new URL("./fixtures/pi/plain-chat.jsonl", import.meta.url), "utf8");
    await writeFile(file, chat);

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

    const readQuota = vi.fn(async () => null);
    let pendingReads = 0;
    let onReadDrained: (() => void) | null = null;
    const waitDrained = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      while (pendingReads > 0) {
        await new Promise<void>((resolve) => { onReadDrained = resolve; });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      resolveTranscript: async () => ({ path: file, nativeSessionKey: file }),
      openTranscript: (locator) => {
        const inner = openPiTranscript({ path: locator.path, nativeSessionKey: locator.nativeSessionKey });
        return {
          ...inner,
          async snapshot(signal) {
            pendingReads++;
            try {
              return await inner.snapshot(signal);
            } finally {
              pendingReads--;
              if (pendingReads === 0) {
                const wake = onReadDrained;
                onReadDrained = null;
                wake?.();
              }
            }
          },
        };
      },
      readQuota,
    };

    const agent = makeAgent();
    const { session, validateSpy, onSnapshotSpy } = await openIdleSession(adapter, agent);
    await settleWatcherReplay(session);
    await waitDrained();

    validateSpy.mockClear();
    onSnapshotSpy.mockClear();
    readQuota.mockClear();
    timelineCounts.diffTimeline = 0;
    timelineCounts.hashItem = 0;

    for (let elapsed = 0; elapsed < 60_000; elapsed += 2_000) {
      await vi.advanceTimersByTimeAsync(2_000);
      await waitDrained();
    }

    expect(validateSpy.mock.calls.length).toBe(2);
    expect(timelineCounts.hashItem).toBe(0);
    expect(timelineCounts.diffTimeline).toBe(0);
    expect(onSnapshotSpy).not.toHaveBeenCalled();
    expect(readQuota.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("lazy openJsonlTranscript resolvePath polling stays silent until the file is discovered", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mux-jsonl-lazy-discover-"));
    dirs.push(dir);
    const file = join(dir, "rollout.jsonl");
    let foundPath: string | null = null;

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const reader = openJsonlTranscript({
      resolvePath: async () => foundPath,
      parseSnapshot: parseSimpleJsonl,
      pollMs: 100,
    });
    const listener = vi.fn();
    const unsubscribe = reader.subscribe(listener);
    try {
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(listener).not.toHaveBeenCalled();

      await writeFile(file, `${JSON.stringify({ id: "u1", role: "user", text: "discovered" })}\n`);
      foundPath = file;
      await vi.advanceTimersByTimeAsync(100);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      reader.close();
    }
  });

  it("still completes a turn when snapshot === previous and backend status transitions from working to idle", async () => {
    let currentSnapshot: TranscriptSnapshot = {
      items: [
        { id: "u1", type: "user_message", text: "old" },
        { id: "a1", type: "assistant_message", text: "done" },
      ],
      timestamps: {},
      chainHead: "a1",
      chainIds: ["u1", "a1"],
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "a1",
      extendsPrevious: () => true,
    };

    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      openTranscript: () => ({
        snapshot: async () => currentSnapshot,
        subscribe: () => () => {},
        close: () => {},
      }),
    };

    const agent = makeAgent({ agent_status: "idle" });
    const { session, events } = await openIdleSession(adapter, agent);

    // Backend starts working and transcript immediately writes the completed turn while backend still reports working.
    agent.agent_status = "working";
    currentSnapshot = {
      items: [
        ...currentSnapshot.items,
        { id: "u2", type: "user_message", text: "next" },
        { id: "a2", type: "assistant_message", text: "reply" },
      ],
      timestamps: {},
      chainHead: "a2",
      chainIds: ["u1", "a1", "u2", "a2"],
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "a2",
      extendsPrevious: () => true,
    };
    await session.live.reconcile();
    expect(session.state.tracker.isActive).toBe(true);

    // Now backend becomes idle while reader returns the exact same cached snapshot reference.
    timelineCounts.diffTimeline = 0;
    timelineCounts.hashItem = 0;
    agent.agent_status = "idle";
    await session.live.reconcile();

    expect(session.state.tracker.isActive).toBe(false);
    expect(timelineCounts.diffTimeline).toBe(0);
    expect(timelineCounts.hashItem).toBe(0);
    expect(events.some((e) => e.type === "session.turn" && e.state === "completed")).toBe(true);
  });

  it("still settles an uncertain prompt when snapshot === previous and the transcript never receives it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const stableSnapshot: TranscriptSnapshot = {
      items: [{ id: "a1", type: "assistant_message", text: "ready" }],
      timestamps: {},
      chainHead: "a1",
      chainIds: ["a1"],
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "a1",
      extendsPrevious: () => true,
    };

    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      openTranscript: () => ({
        snapshot: async () => stableSnapshot,
        subscribe: () => () => {},
        close: () => {},
      }),
      submitPrompt: async () => ({ type: "uncertain", message: "timed out" }),
    };

    const agent = makeAgent({ agent_status: "idle" });
    const { session, events } = await openIdleSession(adapter, agent);

    await session.prompt({
      clientMessageId: "uncertain-1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "did it land?" }] },
    });
    await session.live.reconcile();
    expect(session.state.tracker.isUncertain).toBe(true);

    // Advance past uncertain settle window (15s) while snapshot reference never changes.
    timelineCounts.diffTimeline = 0;
    timelineCounts.hashItem = 0;
    vi.advanceTimersByTime(15_000);
    await session.live.reconcile();

    expect(session.state.tracker.isUncertain).toBe(false);
    expect(session.state.pending).toBeNull();
    expect(timelineCounts.diffTimeline).toBe(0);
    expect(timelineCounts.hashItem).toBe(0);
    expect(events.some((e) => e.type === "session.turn" && e.state === "failed")).toBe(true);
  });

  it("clears unmatched pendingSteers after idle grace window even when snapshot === previous", async () => {
    const stableSnapshot: TranscriptSnapshot = {
      items: [{ id: "u1", type: "user_message", text: "first" }],
      timestamps: {},
      chainHead: "u1",
      chainIds: ["u1"],
      turnState: "idle",
      extendsPrevious: () => true,
    };

    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      supportsSteer: true,
      openTranscript: () => ({
        snapshot: async () => stableSnapshot,
        subscribe: () => () => {},
        close: () => {},
      }),
    };

    let nowMs = 1_000_000;
    const agent = makeAgent({ agent_status: "idle" });
    const { session } = await openIdleSession(adapter, agent, {
      now: () => nowMs,
      pendingSteerIdleExpireMs: 5_000,
    });
    session.state.pendingSteers.push({
      id: "steer-1",
      clientMessageId: "steer-1",
      text: "never echoed",
      previousUserIds: new Set(["u1"]),
      queuedAt: new Date(nowMs).toISOString(),
      idleSince: null,
    });

    timelineCounts.diffTimeline = 0;
    timelineCounts.hashItem = 0;
    await session.live.reconcile();
    // Retained within the idle grace window so a steer draining right at a turn boundary can still correlate.
    expect(session.state.pendingSteers).toHaveLength(1);
    expect(timelineCounts.diffTimeline).toBe(0);
    expect(timelineCounts.hashItem).toBe(0);

    // Cleared once the idle grace window elapses, still without re-diffing the unchanged snapshot.
    nowMs += 5_000;
    await session.live.reconcile();
    expect(session.state.pendingSteers).toEqual([]);
    expect(timelineCounts.diffTimeline).toBe(0);
    expect(timelineCounts.hashItem).toBe(0);
  });

  it("openPiTranscript.subscribe stays silent across poll ticks when fs.watch is active and file stat is unchanged", async () => {
    const root = await realpath(new URL("../node_modules/", import.meta.url));
    const dir = await mkdtemp(join(root, "mux-pi-sub-silent-"));
    dirs.push(dir);
    const file = join(dir, "session.jsonl");
    const chat = await readFile(new URL("./fixtures/pi/plain-chat.jsonl", import.meta.url), "utf8");
    await writeFile(file, chat);

    const reader = openPiTranscript({ path: file, nativeSessionKey: file });
    await reader.snapshot();

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const listener = vi.fn();
    const unsubscribe = reader.subscribe(listener);
    const flushIo = () => new Promise<void>((resolve) => setImmediate(resolve));
    // macOS FSEvents may still report the `writeFile` above to the watcher that `subscribe` just created, a little
    // later. That one-off notification is not a poll tick, so wait (real time; only intervals are faked, so no poll
    // runs meanwhile) until the watcher has been quiet for a while, then assert the ticks themselves stay silent.
    const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    for (let settled = 0, waited = 0; settled < 300 && waited < 5_000; waited += 50) {
      const before = listener.mock.calls.length;
      await realSleep(50);
      settled = listener.mock.calls.length === before ? settled + 50 : 0;
    }
    listener.mockClear();
    try {
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(2_000);
        await flushIo();
        await flushIo();
      }
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      reader.close();
    }
  });
  it("openPiTranscript.subscribe does not re-notify every tick for an existing but unusable transcript", async () => {
    const root = await realpath(new URL("../node_modules/", import.meta.url));
    const dir = await mkdtemp(join(root, "mux-pi-sub-unsafe-"));
    dirs.push(dir);
    const real = join(dir, "real");
    await mkdir(real);
    await writeFile(join(real, "session.jsonl"), await readFile(new URL("./fixtures/pi/plain-chat.jsonl", import.meta.url), "utf8"));
    await symlink(real, join(dir, "link"));
    // A symlinked ancestor makes the file present on stat but rejected by openSafePiFile.
    const reader = openPiTranscript({ path: join(dir, "link", "session.jsonl"), nativeSessionKey: "unsafe" });
    expect((await reader.snapshot()).turnState).toBe("unknown");

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // Real (unfaked) setTimeout lets the stat poll and the follow-up snapshot I/O finish between ticks.
    const settleIo = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    // Like LiveSession, every notification is followed by a snapshot read.
    const listener = vi.fn(() => { void reader.snapshot().catch(() => {}); });
    const unsubscribe = reader.subscribe(listener);
    try {
      // macOS FSEvents can replay the fixture writes above once the directory watcher starts; let that land first.
      if (process.platform === "darwin") await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      listener.mockClear();
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(2_000);
        await settleIo();
      }
      expect(listener.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      unsubscribe();
      reader.close();
    }
  });
});
