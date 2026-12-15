import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import {
  evaluateBusyVerdict,
  isSlashCommandSteerText,
  shouldSuppressStaleWorking,
  TURN_STATE_UNKNOWN_NOTICE_ID,
  type StaleWorkingGuard,
} from "../server/busy-verdict.js";
import type { HarnessAdapter, TranscriptSnapshot } from "../server/harness/types.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { writeHcSessionHook } from "../server/herdr-core/session-resolve.js";
import { PendingSteerStore } from "../server/pending-steers.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-desync" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: FAKE_HARNESS_ID,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    status_changed_ms: null,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "hc:ws:1",
    tab_id: "hc:tab:1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
    ...overrides,
  };
}

function makePrompt(id: string, text: string, delivery: "auto" | "steer" = "auto"): ProviderPrompt {
  return {
    clientMessageId: id,
    delivery,
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

const sessions: MuxHarnessSession[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const session of sessions.splice(0)) session.close();
});

async function setupSession(options: {
  initialStatus?: AgentStatus;
  statusChangedMs?: number | null;
  now?: () => number;
  transcriptIdleSettleMs?: number;
  pendingSteers?: PendingSteerStore;
  pendingSteerIdleExpireMs?: number;
  customSnapshot?: () => Promise<TranscriptSnapshot>;
  supportsConfigure?: boolean;
} = {}) {
  const store = new FakeTranscript();
  store.set([
    { id: "u0", kind: "user", text: "old" },
    { id: "a0", kind: "assistant", text: "old reply" },
  ]);
  let agent = makeAgent({
    agent_status: options.initialStatus ?? "idle",
    status_changed_ms: options.statusChangedMs ?? null,
  });
  let listError: Error | null = null;
  const submitted: string[] = [];
  const base = makeFakeAdapter(store);
  const adapter: HarnessAdapter = {
    ...base,
    supportsSteer: true,
    submitPrompt: async (_target, text) => {
      submitted.push(text);
      return { type: "accepted" };
    },
    ...(options.supportsConfigure
      ? {
          readConfig: async () => ({
            model: "m1",
            thinkingLevel: null,
            models: [
              { id: "m1", label: "M1", thinkingLevels: [] },
              { id: "m2", label: "M2", thinkingLevels: [] },
            ],
          }),
          configure: async (_target, next) => ({
            type: "configured" as const,
            config: {
              model: next.model ?? "m1",
              thinkingLevel: next.thinkingLevel ?? null,
              models: [
                { id: "m1", label: "M1", thinkingLevels: [] },
                { id: "m2", label: "M2", thinkingLevels: [] },
              ],
            },
          }),
        }
      : {}),
    ...(options.customSnapshot
      ? {
          openTranscript: () => ({
            snapshot: options.customSnapshot!,
            subscribe: () => () => {},
            close: () => {},
          }),
        }
      : {}),
  };
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("s-desync", bindingOf(agent, adapter), {
    adapter,
    listAgents: async () => {
      if (listError) throw listError;
      return [structuredClone(agent)];
    },
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:t1",
            foreground_process_group_id: 100,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      return { type: "ok" };
    }),
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (event) => events.push(event),
    ...(options.now ? { now: options.now } : {}),
    ...(options.transcriptIdleSettleMs !== undefined ? { transcriptIdleSettleMs: options.transcriptIdleSettleMs } : {}),
    ...(options.pendingSteers ? { pendingSteers: options.pendingSteers } : {}),
    ...(options.pendingSteerIdleExpireMs !== undefined
      ? { pendingSteerIdleExpireMs: options.pendingSteerIdleExpireMs }
      : {}),
  });
  sessions.push(session);
  await session.open(baseConfig, "skip");
  await session.live.reconcile();
  return {
    session,
    store,
    events,
    submitted,
    get agent() { return agent; },
    setAgent(patch: Partial<AgentInfo>) { agent = { ...agent, ...patch }; },
    setListError(err: Error | null) { listError = err; },
  };
}

describe("P0-1 evaluateBusyVerdict & P0-2 shouldSuppressStaleWorking", () => {
  it("classifies blocked, active turn, working, unknown, transcript disagreement, and settled working consistently", () => {
    const idleSnap: TranscriptSnapshot = {
      items: [],
      timestamps: {},
      turnState: "idle",
      chainHead: "a1",
      chainIds: ["a1"],
      extendsPrevious: () => true,
    };
    const workingSnap: TranscriptSnapshot = { ...idleSnap, turnState: "working", chainHead: "tool-1" };
    const unknownSnap: TranscriptSnapshot = { ...idleSnap, turnState: "unknown", chainHead: "tool-1" };
    const unreadableSnap: TranscriptSnapshot = { ...idleSnap, unreadable: "oversized" };

    expect(
      evaluateBusyVerdict({ trackerActive: false, status: "blocked", turnEvidence: "transcript", snapshot: idleSnap, settledWorkingHead: null }),
    ).toMatchObject({ kind: "busy", reason: "status_blocked", backendBusy: true, disagreed: false });

    expect(
      evaluateBusyVerdict({ trackerActive: true, status: "idle", turnEvidence: "transcript", snapshot: idleSnap, settledWorkingHead: null }),
    ).toMatchObject({ kind: "busy", reason: "turn", backendBusy: false, disagreed: false });

    expect(
      evaluateBusyVerdict({ trackerActive: false, status: "working", turnEvidence: "transcript", snapshot: idleSnap, settledWorkingHead: null }),
    ).toMatchObject({ kind: "busy", reason: "status_working", backendBusy: true, disagreed: false });

    expect(
      evaluateBusyVerdict({ trackerActive: false, status: "unknown", turnEvidence: "transcript", snapshot: idleSnap, settledWorkingHead: null }),
    ).toMatchObject({ kind: "unknown", reason: "status_unknown", disagreed: false });

    expect(
      evaluateBusyVerdict({ trackerActive: false, status: "idle", turnEvidence: "transcript", snapshot: workingSnap, settledWorkingHead: null }),
    ).toMatchObject({ kind: "unknown", reason: "transcript_working", transcriptBusy: true, disagreed: true });

    expect(
      evaluateBusyVerdict({ trackerActive: false, status: "idle", turnEvidence: "transcript", snapshot: workingSnap, settledWorkingHead: "tool-1" }),
    ).toMatchObject({ kind: "idle", reason: "idle", transcriptBusy: false, disagreed: false });

    expect(
      evaluateBusyVerdict({ trackerActive: false, status: "idle", turnEvidence: "transcript", snapshot: unknownSnap, settledWorkingHead: "tool-1" }),
    ).toMatchObject({ kind: "unknown", reason: "transcript_unknown", disagreed: true });

    expect(
      evaluateBusyVerdict({ trackerActive: false, status: "idle", turnEvidence: "transcript", snapshot: unreadableSnap, settledWorkingHead: null }),
    ).toMatchObject({ kind: "unknown", reason: "transcript_unreadable", disagreed: true });

    expect(
      evaluateBusyVerdict({
        trackerActive: false,
        status: "done",
        turnEvidence: "transcript",
        snapshot: idleSnap,
        settledWorkingHead: null,
        transcriptReadFailed: true,
      }),
    ).toMatchObject({ kind: "unknown", reason: "transcript_unreadable", disagreed: true });
  });

  it("bounds staleWorking via status_changed_ms, 5 s expiry, clock skew, and single-echo fallback", () => {
    // 1. With status_changed_ms: echo <= ref suppresses until 5 s, then expires.
    const guardWithTs: StaleWorkingGuard = { endId: "e1", echoed: false, armedAtMs: 10_000, armedStatusMs: 9_900, suppressedCount: 0 };
    expect(shouldSuppressStaleWorking({ guard: guardWithTs, currentEndId: "e1", statusChangedMs: 9_900, now: 10_500 })).toEqual({
      suppress: true,
      clear: false,
    });
    expect(shouldSuppressStaleWorking({ guard: guardWithTs, currentEndId: "e1", statusChangedMs: 9_900, now: 14_999 })).toEqual({
      suppress: true,
      clear: false,
    });
    expect(shouldSuppressStaleWorking({ guard: guardWithTs, currentEndId: "e1", statusChangedMs: 9_900, now: 15_000 })).toEqual({
      suppress: false,
      clear: true,
    });

    // 2. New activity (status_changed_ms > ref) clears and opens turn immediately.
    const guardNew: StaleWorkingGuard = { endId: "e1", echoed: false, armedAtMs: 10_000, armedStatusMs: 9_900, suppressedCount: 0 };
    expect(shouldSuppressStaleWorking({ guard: guardNew, currentEndId: "e1", statusChangedMs: 10_001, now: 10_050 })).toEqual({
      suppress: false,
      clear: true,
    });

    // 3. Clock skew (> 60 s between armedStatusMs and armedAtMs) uses armedStatusMs as reference.
    const guardSkew: StaleWorkingGuard = { endId: "e1", echoed: false, armedAtMs: 10_000, armedStatusMs: 900_000, suppressedCount: 0 };
    expect(shouldSuppressStaleWorking({ guard: guardSkew, currentEndId: "e1", statusChangedMs: 900_000, now: 10_200 })).toEqual({
      suppress: true,
      clear: false,
    });
    expect(shouldSuppressStaleWorking({ guard: guardSkew, currentEndId: "e1", statusChangedMs: 900_001, now: 10_200 })).toEqual({
      suppress: false,
      clear: true,
    });

    // 4. Without status_changed_ms (tmux/Rex/unit): suppresses at most ONE echo.
    const guardNoTs: StaleWorkingGuard = { endId: "e1", echoed: false, armedAtMs: 10_000, armedStatusMs: null, suppressedCount: 0 };
    expect(shouldSuppressStaleWorking({ guard: guardNoTs, currentEndId: "e1", statusChangedMs: null, now: 10_100 })).toEqual({
      suppress: true,
      clear: false,
    });
    expect(guardNoTs.echoed).toBe(true);
    expect(shouldSuppressStaleWorking({ guard: guardNoTs, currentEndId: "e1", statusChangedMs: null, now: 10_200 })).toEqual({
      suppress: false,
      clear: true,
    });
  });
});

describe("P0-1 & P0-2 turn-state deadlock fixes", () => {
  it("breaks Stop -> early-abort -> persistent working deadlock (re-opens turn instead of not-running + refused)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(100_000);
    const rig = await setupSession({ statusChangedMs: 99_000 });

    await rig.session.prompt(makePrompt("p1", "long task"));
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();

    // Stop lands while backend briefly reports idle and user entry is missing -> early-abort cancels turn and arms staleWorking.
    await rig.session.interrupt("stop-1");
    rig.setAgent({ agent_status: "idle", status_changed_ms: 100_100 });
    vi.setSystemTime(101_200);
    await rig.session.live.reconcile();
    vi.setSystemTime(102_400);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(rig.session.state.staleWorking).not.toBeNull();

    // Backend reports real new working activity (status_changed_ms > armedAtMs): opens turn IMMEDIATELY!
    rig.setAgent({ agent_status: "working", status_changed_ms: 102_500 });
    await rig.session.live.reconcile();
    expect(rig.session.state.staleWorking).toBeNull();
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();

    // Prompt while running is refused with not_written/busy (UI and gate agree it's running!).
    await rig.session.prompt(makePrompt("p-busy", "while running"));
    expect(
      rig.events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "p-busy"),
    ).toMatchObject({ result: { type: "failed", error: { code: "not_written" } } });

    // Once backend finishes and transcript closes the turn, the next prompt is accepted!
    rig.store.append({ id: "u1", kind: "user", text: "long task" });
    rig.store.append({ id: "a1", kind: "assistant", text: "done" });
    rig.setAgent({ agent_status: "idle", status_changed_ms: 104_000 });
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    await rig.session.prompt(makePrompt("p2", "next task"));
    expect(
      rig.events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "p2"),
    ).toMatchObject({ result: { type: "turn" } });
  });

  it("without status_changed_ms, staleWorking suppresses at most 1 working echo and opens turn on the 2nd", async () => {
    const rig = await setupSession({ statusChangedMs: null });
    rig.session.state.staleWorking = { endId: "a0", echoed: false, armedAtMs: 1_000, armedStatusMs: null, suppressedCount: 0 };

    rig.setAgent({ agent_status: "working", status_changed_ms: null });
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    // Second working observation breaks out of suppression and opens a terminal-origin turn.
    await rig.session.live.reconcile();
    expect(rig.session.state.staleWorking).toBeNull();
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();
  });

  it("main send gate immediately opens a turn when it discovers live backend working with no active turn", async () => {
    const rig = await setupSession();
    // Backend silently became working without a prior reconcile.
    rig.setAgent({ agent_status: "working", status_changed_ms: 50_000 });
    await rig.session.prompt(makePrompt("p-sync", "hello"));

    expect(
      rig.events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "p-sync"),
    ).toMatchObject({ result: { type: "failed", error: { code: "not_written" } } });
    // Tracker immediately shows active turn (running + Stop) instead of "not running + refused"!
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();
    expect(rig.events.some((e) => e.type === "session.turn" && e.state === "started")).toBe(true);
  });

  it("checkTranscriptIdleSettle records settledWorkingHead on non-user trailing items so gate, config, and UI all agree idle", async () => {
    let snap: TranscriptSnapshot = {
      items: [
        { id: "u0", type: "user_message", text: "old" },
        { id: "a0", type: "assistant_message", text: "old reply" },
      ],
      timestamps: {},
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "a0",
      chainHead: "a0",
      chainIds: ["u0", "a0"],
      extendsPrevious: () => true,
    };
    const rig = await setupSession({
      transcriptIdleSettleMs: 20,
      supportsConfigure: true,
      customSnapshot: async () => snap,
    });

    await rig.session.prompt(makePrompt("p1", "run tool"));
    rig.setAgent({ agent_status: "working", state_change_seq: 2 });
    // Trailing item is a non-user tool_call (not user_message), leaving turnState === "working".
    snap = {
      items: [
        ...snap.items,
        { id: "u1", type: "user_message", text: "run tool" },
        { id: "tool-1", type: "tool_call", callId: "c1", name: "Bash", status: "completed", error: null, detail: { type: "unknown", input: null, output: null } },
      ],
      timestamps: {},
      turnState: "working",
      lastTurnEnd: "completed",
      lastTurnEndId: "a0",
      chainHead: "tool-1",
      chainIds: ["u0", "a0", "u1", "tool-1"],
      extendsPrevious: () => true,
    };
    await rig.session.live.reconcile();

    // Backend goes idle without any new lastTurnEndId; safety valve settles the turn.
    rig.setAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 1 });
    await rig.session.live.reconcile();
    await new Promise((r) => setTimeout(r, 40));
    await rig.session.live.reconcile();

    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(rig.session.state.settledWorkingHead).toBe("tool-1");
    // No unknown-state warning notice and no interrupted notification.
    expect(rig.events.some((e) => e.type === "session.notice" && e.notice.id === TURN_STATE_UNKNOWN_NOTICE_ID)).toBe(false);
    expect(rig.events.some((e) => e.type === "timeline.item" && e.item.type === "notification")).toBe(false);

    // Config gate agrees it is idle.
    await rig.session.configure("cfg-1", { model: "m2" });
    expect(rig.events.some((e) => e.type === "request.completed" && e.requestId === "cfg-1")).toBe(true);

    // Next prompt is accepted cleanly!
    await rig.session.prompt(makePrompt("p2", "after tool settle"));
    expect(
      rig.events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "p2"),
    ).toMatchObject({ result: { type: "turn" } });
  });

  it("checkEarlyAbort refuses to cancel when transcript read failed, unreadable, unknown, or progressed to working", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(200_000);
    let mode: "idle" | "throw" | "unknown" | "progressed_working" | "unreadable" = "idle";
    const baseSnap: TranscriptSnapshot = {
      items: [
        { id: "u0", type: "user_message", text: "old" },
        { id: "a0", type: "assistant_message", text: "old reply" },
      ],
      timestamps: {},
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "a0",
      chainHead: "a0",
      chainIds: ["u0", "a0"],
      extendsPrevious: () => true,
    };
    const rig = await setupSession({
      customSnapshot: async () => {
        if (mode === "throw") throw new Error("read failed");
        if (mode === "unknown") return { ...baseSnap, turnState: "unknown" };
        if (mode === "unreadable") return { ...baseSnap, unreadable: "oversized" };
        if (mode === "progressed_working") {
          return {
            ...baseSnap,
            turnState: "working",
            chainHead: "tool-progressed",
            chainIds: ["u0", "a0", "tool-progressed"],
          };
        }
        return baseSnap;
      },
    });

    await rig.session.prompt(makePrompt("p1", "do work"));
    await rig.session.interrupt("stop-1");
    rig.setAgent({ agent_status: "idle" });

    // Case 1: transcript progressed to working without user_message -> must NOT cancel.
    mode = "progressed_working";
    vi.setSystemTime(201_500);
    await rig.session.live.reconcile();
    vi.setSystemTime(203_000);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();

    // Case 2: transcript turnState is unknown -> must NOT cancel.
    mode = "unknown";
    vi.setSystemTime(204_500);
    await rig.session.live.reconcile();
    vi.setSystemTime(206_000);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();

    // Case 3: transcript read throws -> must NOT cancel.
    mode = "throw";
    vi.setSystemTime(207_500);
    await rig.session.live.reconcile();
    vi.setSystemTime(209_000);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();
  });
});

describe("P0-5 steered slash commands", () => {
  it("matches slash commands but not file paths or plain text", () => {
    expect(isSlashCommandSteerText("/swarm board")).toBe(true);
    expect(isSlashCommandSteerText("/usage")).toBe(true);
    expect(isSlashCommandSteerText("  /compact  ")).toBe(true);
    expect(isSlashCommandSteerText("/plugin:cmd arg")).toBe(true);
    expect(isSlashCommandSteerText("/Users/foo/bar")).toBe(false);
    expect(isSlashCommandSteerText("/a/b/c check this")).toBe(false);
    expect(isSlashCommandSteerText("hello /usage")).toBe(false);
    expect(isSlashCommandSteerText("/")).toBe(false);
  });

  it("drops unmatched /command steer on turn end with an info notice while regular steers keep 5 s grace", async () => {
    let nowMs = 1_700_000_000_000;
    const pendingSteers = new PendingSteerStore();
    const rig = await setupSession({
      now: () => nowMs,
      pendingSteers,
      pendingSteerIdleExpireMs: 5_000,
    });

    await rig.session.prompt(makePrompt("t1", "start work"));
    rig.setAgent({ agent_status: "working", state_change_seq: 2 });
    rig.store.append({ id: "u1", kind: "user", text: "start work" });
    await rig.session.live.reconcile();

    // Queue a slash-command steer, a file-path steer, and a regular steer.
    await rig.session.prompt(makePrompt("st-slash", "/swarm board", "steer"));
    await rig.session.prompt(makePrompt("st-path", "/Users/foo/bar", "steer"));
    await rig.session.prompt(makePrompt("st-regular", "Also check tests", "steer"));
    expect(pendingSteers.get("agent-desync").items.map((i) => i.id)).toEqual(["st-slash", "st-path", "st-regular"]);

    // Turn ends without echoing any steer into transcript.
    rig.setAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 1 });
    rig.store.append({ id: "a1", kind: "assistant", text: "finished" });
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    // Slash steer is dropped immediately with info notice; path & regular steers stay for their 5 s idle grace window!
    expect(rig.session.state.pendingSteers.map((s) => s.id)).toEqual(["st-path", "st-regular"]);
    expect(pendingSteers.get("agent-desync").items.map((i) => i.id)).toEqual(["st-path", "st-regular"]);
    const notice = rig.events.find((e) => e.type === "session.notice" && e.notice.id === "slash-steer-dropped");
    expect(notice).toMatchObject({
      type: "session.notice",
      notice: {
        id: "slash-steer-dropped",
        severity: "info",
        title: "Command sent to terminal",
        description: expect.stringContaining("/swarm board"),
      },
    });

    // After 1 s (within 5 s grace), regular & path steers are still queued.
    nowMs += 1_000;
    await rig.session.live.reconcile();
    expect(rig.session.state.pendingSteers.map((s) => s.id)).toEqual(["st-path", "st-regular"]);

    // After 5 s continuous idle, remaining steers expire.
    nowMs += 5_000;
    await rig.session.live.reconcile();
    expect(rig.session.state.pendingSteers).toEqual([]);
  });
});

describe("LiveSession.resync(), clearPaseoErrorIfIdle(), and turn-state-unknown notice", () => {
  it("resync() clears stuck staleWorking, opens busy turn, resolves disagreed unknown notice, and handles failed reads as unknown", async () => {
    let snap: TranscriptSnapshot = {
      items: [
        { id: "u0", type: "user_message", text: "old" },
        { id: "a0", type: "assistant_message", text: "old reply" },
      ],
      timestamps: {},
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "a0",
      chainHead: "a0",
      chainIds: ["u0", "a0"],
      extendsPrevious: () => true,
    };
    let throwSnap = false;
    const rig = await setupSession({
      customSnapshot: async () => {
        if (throwSnap) throw new Error("disk read failed");
        return snap;
      },
    });

    // 1. Stuck staleWorking while backend is actually working -> resync clears it and opens a turn!
    rig.session.state.staleWorking = { endId: "a0", echoed: false, armedAtMs: Date.now(), armedStatusMs: 100, suppressedCount: 0 };
    rig.setAgent({ agent_status: "working", status_changed_ms: 100 });
    const busyRes = await rig.session.live.resync();
    expect(busyRes.status).toBe("busy");
    expect(busyRes.activeTurn).not.toBeNull();
    expect(rig.session.state.staleWorking).toBeNull();
    expect(rig.session.live.clearPaseoErrorIfIdle()).toBe(false);

    // 2. Backend becomes idle and transcript closes -> resync reports idle and clearPaseoErrorIfIdle emits canceled turn.
    snap = {
      ...snap,
      items: [...snap.items, { id: "a1", type: "assistant_message", text: "done" }],
      lastTurnEndId: "a1",
      chainHead: "a1",
      chainIds: ["u0", "a0", "a1"],
      turnState: "idle",
    };
    rig.setAgent({ agent_status: "idle" });
    const idleRes = await rig.session.live.resync();
    expect(idleRes).toMatchObject({ status: "idle", reason: "idle", activeTurn: null, hasPendingApproval: false });
    expect(rig.session.live.clearPaseoErrorIfIdle()).toBe(true);
    expect(
      rig.events.some((e) => e.type === "session.turn" && e.turnId.startsWith("resync-") && e.state === "canceled"),
    ).toBe(true);

    // 3. Disagreement (backend idle, transcript unsettled working) emits deduped warning notice, dismissed once idle.
    snap = { ...snap, turnState: "working", chainHead: "tool-hanging", chainIds: ["u0", "a0", "a1", "tool-hanging"] };
    await rig.session.live.reconcile();
    await rig.session.live.reconcile();
    const unknownNotices = rig.events.filter(
      (e) => e.type === "session.notice" && e.notice.id === TURN_STATE_UNKNOWN_NOTICE_ID && !e.notice.dismissed,
    );
    expect(unknownNotices).toHaveLength(1);
    expect(unknownNotices[0]).toMatchObject({
      notice: { severity: "warning", description: expect.stringContaining("Sync status") },
    });

    snap = { ...snap, turnState: "idle", lastTurnEndId: "a2", chainHead: "a2", chainIds: ["u0", "a0", "a1", "tool-hanging", "a2"] };
    const resolved = await rig.session.live.resync();
    expect(resolved.status).toBe("idle");
    expect(
      rig.events.some(
        (e) => e.type === "session.notice" && e.notice.id === TURN_STATE_UNKNOWN_NOTICE_ID && e.notice.dismissed === true,
      ),
    ).toBe(true);

    // 3b. Failed resync while unknown notice is active MUST preserve tracking so a later idle reconcile still dismisses it.
    snap = { ...snap, turnState: "working", chainHead: "tool-hanging-2", chainIds: ["u0", "a0", "a1", "tool-hanging", "a2", "tool-hanging-2"] };
    await rig.session.live.reconcile();
    throwSnap = true;
    const failedWhileUnknown = await rig.session.live.resync();
    expect(failedWhileUnknown).toMatchObject({ status: "unknown", reason: "transcript_unreadable" });
    throwSnap = false;
    snap = { ...snap, turnState: "idle", lastTurnEndId: "a3", chainHead: "a3", chainIds: ["u0", "a0", "a1", "tool-hanging", "a2", "tool-hanging-2", "a3"] };
    const dismissedCountBefore = rig.events.filter(
      (e) => e.type === "session.notice" && e.notice.id === TURN_STATE_UNKNOWN_NOTICE_ID && e.notice.dismissed === true,
    ).length;
    await rig.session.live.reconcile();
    const dismissedCountAfter = rig.events.filter(
      (e) => e.type === "session.notice" && e.notice.id === TURN_STATE_UNKNOWN_NOTICE_ID && e.notice.dismissed === true,
    ).length;
    expect(dismissedCountAfter).toBe(dismissedCountBefore + 1);

    // 4. Failed transcript read -> resync returns unknown (NEVER idle).
    throwSnap = true;
    const readFailed = await rig.session.live.resync();
    expect(readFailed).toMatchObject({ status: "unknown", reason: "transcript_unreadable" });
    throwSnap = false;

    // 5. Failed backend validation -> resync returns unknown (NEVER idle).
    rig.setListError(new Error("socket offline"));
    const valFailed = await rig.session.live.resync();
    expect(valFailed).toMatchObject({ status: "unknown", reason: "validation_failed" });

    // 6. Send gate refusing on live working opens a turn even while staleWorking is armed (no not-running + refused gap).
    rig.setListError(null);
    rig.session.state.staleWorking = { endId: "a3", echoed: false, armedAtMs: Date.now(), armedStatusMs: 999, suppressedCount: 0 };
    rig.setAgent({ agent_status: "working", status_changed_ms: 999 });
    await rig.session.prompt(makePrompt("gate-vs-stale", "hello"));
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();
    expect(rig.session.state.staleWorking).toBeNull();
  });
});

describe("herdr-core status_changed_ms propagation", () => {
  it("propagates terminal.status_ms, incremental observer status_ms, hook latestEventTs, and agentPrompt timestamp", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hc-status-ms-"));
    const socketPath = join(dir, "hc.sock");
    const subSockets: Socket[] = [];
    let currentTerm = {
      address: "t1",
      name: "demo",
      pid: 200,
      cwd: "/work",
      state: "running",
      turn: 3,
      status_ms: 1_700_000_001_234,
      foreground: { pid: 200, name: "claude", argv: ["claude"], cwd: "/work" },
      status: { app: "claude", state: "idle" },
    };

    const server: Server = createServer((sock) => {
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buf += chunk;
        for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
          if (req.method === "hello") {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } })}\n`);
          } else if (req.method === "terminal.list") {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { terminals: [currentTerm] } })}\n`);
          } else if (req.method === "terminal.get") {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: currentTerm })}\n`);
          } else if (req.method === "terminal.send") {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { turn: 4, started: true } })}\n`);
          } else if (req.method === "events.subscribe") {
            subSockets.push(sock);
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { terminals: [currentTerm] } })}\n`);
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const fixedNow = 1_700_000_009_999;
    const hookStateDir = join(dir, "hc-sessions");
    const hcEventsDir = join(dir, "hc-events");
    await mkdir(hcEventsDir, { recursive: true });
    let useHook = false;

    const client = createHerdrCoreClient({
      socketPath,
      snapshotCacheTtlMs: 0,
      now: () => fixedNow,
      preferHookStatus: () => useHook,
      readProcessStartTimeMs: async () => 1_700_000_000_000,
      hookStateDir,
      hookEventsDir: hcEventsDir,
      home: dir,
      env: {},
    });

    try {
      // 1. terminal.get / agent.list propagates status_ms.
      const listed = await client.agentList();
      expect(listed.agents[0]?.status_changed_ms).toBe(1_700_000_001_234);

      // 2. agent.prompt synthesizes status_changed_ms = now().
      const prompted = await client.agentPrompt({ target: "hc:t1", text: "hi" });
      expect(prompted.agent.agent_status).toBe("working");
      expect(prompted.agent.status_changed_ms).toBe(fixedNow);

      // 3. Incremental status event with status_ms is accepted cleanly by observer without dropping status_ms.
      const sub = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t1" }]);
      const iter = sub[Symbol.asyncIterator]();
      const firstEv = await iter.next();
      expect(firstEv.value?.event).toBe("observer.connected");
      const subSock = subSockets.at(-1)!;
      subSock.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "event",
          params: { type: "status", terminal: "t1", data: { status: { app: "claude", state: "working" }, status_ms: 1_700_000_005_555 } },
        })}\n`,
      );
      const statusEv = await iter.next();
      expect(statusEv.value?.event).toBe("pane.agent_status_changed");
      expect((statusEv.value?.data as { agent_status?: string })?.agent_status).toBe("working");
      sub.close();

      // 4. preferHookStatus overriding OSC status populates status_changed_ms from hook latestEventTs.
      const hookTs = 1_700_000_007_777;
      await writeFile(
        join(hcEventsDir, `addr-t1-${hookTs}-ev-200-deadbeef.json`),
        JSON.stringify({
          v: 1,
          id: "ev-1",
          agent: "claude",
          event: "UserPromptSubmit",
          sessionId: "sess-1",
          ts: hookTs,
          pid: 200,
          ancestors: [200],
          address: "t1",
        }),
      );
      // Write session hook file so resolveHcSessionRef resolves sess-1 for address t1.
      await writeHcSessionHook(
        { address: "t1", agent: "claude", kind: "id", value: "sess-1", pid: 200 },
        { hookStateDir, home: dir, env: {} },
      );
      useHook = true;
      currentTerm = { ...currentTerm, status: { app: "claude", state: "idle" }, status_ms: 1_700_000_001_000 };
      const hookListed = await client.agentList();
      expect(hookListed.agents[0]?.agent_status).toBe("working");
      expect(hookListed.agents[0]?.status_changed_ms).toBe(hookTs);
    } finally {
      client.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
