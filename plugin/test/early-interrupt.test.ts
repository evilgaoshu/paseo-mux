import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { MuxHarnessSession } from "../server/session.js";
import { bindingOf } from "../server/binding.js";
import type { RestoredPromptOutcome, TranscriptSnapshot } from "../server/harness/types.js";
import { classifyInterruptedSettle, latestNewUserItem } from "../server/timeline.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

/**
 * V2: Stop arrives almost immediately after a prompt. The harness may write the user entry
 * followed by an aborted assistant entry. Whatever point the interrupt lands at (submit still in flight, submit done
 * but no user entry yet, user entry present but no abort yet), the Paseo turn must end exactly once and the next prompt
 * must be admitted once the agent is idle.
 */
const config = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const agentOf = (status: AgentStatus): AgentInfo => ({ terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: status,
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
  workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
  launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 });
const prompt = (id: string, text = "hello"): ProviderPrompt => ({ clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } });
const sessions: MuxHarnessSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

async function setup(discard?: (text: string) => Promise<RestoredPromptOutcome>) {
  const agent = agentOf("idle");
  const store = new FakeTranscript();
  store.set([{ id: "old-user", kind: "user", text: "old" }, { id: "old-end", kind: "assistant", text: "old answer" }]);
  const adapter = makeFakeAdapter(store);
  const discards: string[] = [];
  if (discard) adapter.discardRestoredPrompt = async (_target, text) => { discards.push(text); return discard(text); };
  const events: ProviderEvent[] = [];
  const sent: string[] = [];
  let gate: Promise<void> | null = null;
  const session = new MuxHarnessSession("s", bindingOf(agent, adapter), {
    adapter, listAgents: async () => [structuredClone(agent)],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "pane",
        foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } };
      sent.push(method);
      if (method === "agent.prompt") await gate;
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  await session.open(config, "skip");
  await session.live.reconcile();
  const hold = () => { let release!: () => void; gate = new Promise<void>((resolve) => { release = resolve; }); return release; };
  return { session, store, agent, events, sent, hold, discards };
}
const turnStates = (events: ProviderEvent[]) => events.flatMap((e) => e.type === "session.turn" ? [e.state] : []);
const results = (events: ProviderEvent[]) => events.flatMap((e) => e.type === "session.prompt_result" ? [`${e.clientMessageId}:${e.result.type}`] : []);
const abortedTurn = (store: FakeTranscript) => {
  store.append({ id: "u1", kind: "user", text: "hello" });
  store.append({ id: "a1", kind: "assistant", text: "", end: "aborted" });
};

describe("V2 early Stop", () => {
  for (const muxStatus of ["idle", "working", "done"] as const) describe(`herdr status ${muxStatus}`, () => {
    it("Stop while submit is still in flight ends the turn and keeps input usable", async () => {
      const { session, store, agent, events, sent, hold } = await setup();
      const release = hold();
      const pending = session.prompt(prompt("p1"));
      await new Promise((r) => setTimeout(r, 5));
      const stop = session.interrupt("stop-1"); // tracker is still pending: Stop waits for the delivery
      await new Promise((r) => setTimeout(r, 5));
      expect(sent.filter((m) => m === "pane.send_keys")).toHaveLength(0);
      release();
      await pending;
      await stop;
      // The Stop was applied to the turn it was pressed for, not dropped.
      expect(sent.filter((m) => m === "pane.send_keys")).toHaveLength(1);
      expect(events.some((e) => e.type === "request.completed" && e.requestId === "stop-1")).toBe(true);
      abortedTurn(store);
      agent.agent_status = muxStatus;
      await session.live.reconcile();
      agent.agent_status = "idle";
      await session.live.reconcile();
      expect(turnStates(events)).toEqual(["started", "canceled"]);
      expect(session.state.tracker.activeTurn).toBeNull();
      await session.prompt(prompt("p2", "again"));
      expect(results(events)).toEqual(["p1:turn", "p2:turn"]);
      expect(sent.filter((m) => m === "agent.prompt")).toHaveLength(2);
    });

    it("Stop after submit resolved but before the user entry appears", async () => {
      const { session, store, agent, events } = await setup();
      await session.prompt(prompt("p1"));
      await session.interrupt("stop-1");
      agent.agent_status = muxStatus;
      await session.live.reconcile();
      abortedTurn(store);
      agent.agent_status = "idle";
      await session.live.reconcile();
      expect(turnStates(events)).toEqual(["started", "canceled"]);
      await session.prompt(prompt("p2", "again"));
      expect(results(events)).toEqual(["p1:turn", "p2:turn"]);
    });

    it("Stop after the user entry but before the native abort", async () => {
      const { session, store, agent, events } = await setup();
      await session.prompt(prompt("p1"));
      store.append({ id: "u1", kind: "user", text: "hello" });
      agent.agent_status = muxStatus;
      await session.live.reconcile();
      await session.interrupt("stop-1");
      store.append({ id: "a1", kind: "assistant", text: "", end: "aborted" });
      agent.agent_status = "idle";
      await session.live.reconcile();
      expect(turnStates(events)).toEqual(["started", "canceled"]);
      await session.prompt(prompt("p2", "again"));
      expect(results(events)).toEqual(["p1:turn", "p2:turn"]);
    });
  });

  describe("late backend working echo after the transcript already ended the turn", () => {
    /** The whole turn (user entry + abort) lands before the backend ever reports `working`; the status arrives afterwards. */
    for (const stage of ["submit in flight", "submit resolved", "user entry seen"] as const) {
      it(`does not start a phantom turn that can never end (${stage})`, async () => {
        const { session, store, agent, events, hold } = await setup();
        const release = stage === "submit in flight" ? hold() : null;
        const pending = session.prompt(prompt("p1"));
        if (release) await new Promise((r) => setTimeout(r, 5)); else await pending;
        const stop = session.interrupt("stop-1"); // with submit in flight, Stop waits for the delivery
        if (stage === "user entry seen") { store.append({ id: "u1", kind: "user", text: "hello" }); await session.live.reconcile(); store.append({ id: "a1", kind: "assistant", text: "", end: "aborted" }); }
        else abortedTurn(store);
        await session.live.reconcile(); // the backend still says idle: the transcript alone ends the turn
        release?.();
        await pending;
        await stop;
        expect(turnStates(events)).toEqual(["started", "canceled"]);
        agent.agent_status = "working"; // the backend's late status for the already finished turn
        await session.live.reconcile();
        agent.agent_status = "done";
        await session.live.reconcile();
        await session.live.reconcile();
        expect(turnStates(events)).toEqual(["started", "canceled"]);
        expect(session.state.tracker.activeTurn).toBeNull();
        await session.prompt(prompt("p2", "again"));
        expect(results(events)).toEqual(["p1:turn", "p2:turn"]);
      });
    }

    it("still starts a terminal turn when the transcript moves on", async () => {
      const { session, store, agent, events } = await setup();
      await session.prompt(prompt("p1"));
      abortedTurn(store);
      await session.live.reconcile();
      agent.agent_status = "working";
      await session.live.reconcile();
      store.append({ id: "u2", kind: "user", text: "typed in terminal" });
      await session.live.reconcile();
      expect(turnStates(events)).toEqual(["started", "canceled", "started"]);
      store.append({ id: "a2", kind: "assistant", text: "ok" });
      agent.agent_status = "done";
      await session.live.reconcile();
      expect(turnStates(events)).toEqual(["started", "canceled", "started", "completed"]);
    });
  });
});

describe("no-transcript abort (Stop before the harness recorded the prompt)", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const advance = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
  const noticeIds = (events: ProviderEvent[]) => events.flatMap((e) => e.type === "session.notice" ? [e.notice.id] : []);
  const flush = () => new Promise((r) => setTimeout(r, 5));
  /** The backend idles with no user entry ever written; observe at the given offsets after the interrupt. */
  async function observeIdle(session: MuxHarnessSession, offsets: number[]) {
    let elapsed = 0;
    for (const at of offsets) { advance(at - elapsed); elapsed = at; await session.live.reconcile(); }
  }

  for (const muxStatus of ["idle", "done"] as const) for (const point of ["submit in flight", "submit resolved"] as const) {
    it(`ends canceled exactly once and admits the next prompt (${point}, herdr ${muxStatus})`, async () => {
      const { session, agent, events, hold, discards } = await setup(async () => "cleared");
      const release = point === "submit in flight" ? hold() : null;
      const pending = session.prompt(prompt("p1"));
      if (release) await new Promise((r) => setTimeout(r, 5));
      const stop = session.interrupt("stop-1");
      release?.();
      await pending; await stop;
      agent.agent_status = muxStatus;
      await observeIdle(session, [200, 600, 1000, 1500, 2200, 3000, 12_000]);
      await flush();
      expect(turnStates(events)).toEqual(["started", "canceled"]);
      const canceled = events.find((e) => e.type === "session.turn" && e.state === "canceled");
      expect(canceled).toMatchObject({ error: { message: "Stopped before Fake started this turn; nothing was sent to the model." } });
      expect(noticeIds(events)).not.toContain("interrupt-pending");
      expect(discards).toEqual(["hello"]);
      expect(noticeIds(events)).not.toContain("restored-prompt");
      expect(session.state.tracker.activeTurn).toBeNull();
      await session.prompt(prompt("p2", "again"));
      expect(results(events)).toEqual(["p1:turn", "p2:turn"]);
    });
  }

  it("does not cancel while the backend still says working, or on a single idle observation", async () => {
    const { session, agent, events } = await setup(async () => "cleared");
    await session.prompt(prompt("p1"));
    await session.interrupt("stop-1");
    agent.agent_status = "working";
    await observeIdle(session, [1500, 3000, 5000]);
    expect(turnStates(events)).toEqual(["started"]);
    agent.agent_status = "idle";
    advance(100); await session.live.reconcile();
    expect(turnStates(events)).toEqual(["started"]);
  });

  it("does not cancel before the interrupt has had time to land", async () => {
    const { session, agent, events } = await setup(async () => "cleared");
    await session.prompt(prompt("p1"));
    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    await observeIdle(session, [100, 300, 600, 900]);
    expect(turnStates(events)).toEqual(["started"]);
  });

  it("does not cancel without a Stop (plain slow start with the backend idle)", async () => {
    const { session, agent, events } = await setup(async () => "cleared");
    await session.prompt(prompt("p1"));
    agent.agent_status = "idle";
    await observeIdle(session, [1500, 3000, 6000]);
    expect(turnStates(events)).toEqual(["started"]);
  });

  it("a slow but real start (user entry within the window) is not canceled", async () => {
    const { session, store, agent, events, discards } = await setup(async () => "cleared");
    await session.prompt(prompt("p1"));
    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    await observeIdle(session, [1200]);
    store.append({ id: "u1", kind: "user", text: "hello" });
    await observeIdle(session, [2300, 4000]);
    expect(turnStates(events)).toEqual(["started"]);
    expect(discards).toEqual([]);
    store.append({ id: "a1", kind: "assistant", text: "", end: "aborted" });
    await observeIdle(session, [4100]);
    expect(turnStates(events)).toEqual(["started", "canceled"]);
  });

  it("a user entry that appears after the cancel is a separate terminal turn, never the canceled one", async () => {
    const { session, store, agent, events } = await setup(async () => "cleared");
    await session.prompt(prompt("p1"));
    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    await observeIdle(session, [1200, 2400]);
    await flush();
    expect(turnStates(events)).toEqual(["started", "canceled"]);
    const first = events.find((e) => e.type === "session.turn");
    store.append({ id: "u1", kind: "user", text: "hello" });
    agent.agent_status = "working";
    await session.live.reconcile();
    expect(turnStates(events)).toEqual(["started", "canceled", "started"]);
    const turnIds = events.flatMap((e) => e.type === "session.turn" ? [e.turnId] : []);
    expect(turnIds[2]).not.toBe(turnIds[0]);
    expect(first).toBeDefined();
    store.append({ id: "a1", kind: "assistant", text: "late answer" });
    agent.agent_status = "done";
    await session.live.reconcile();
    expect(turnStates(events)).toEqual(["started", "canceled", "started", "completed"]);
    expect(results(events)).toEqual(["p1:turn"]);
  });

  it("a late backend working for the aborted turn does not open a phantom turn", async () => {
    const { session, agent, events } = await setup(async () => "cleared");
    await session.prompt(prompt("p1"));
    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    await observeIdle(session, [1200, 2400]);
    expect(turnStates(events)).toEqual(["started", "canceled"]);
    agent.agent_status = "working";
    await session.live.reconcile();
    agent.agent_status = "idle";
    await session.live.reconcile(); await session.live.reconcile();
    expect(turnStates(events)).toEqual(["started", "canceled"]);
    await session.prompt(prompt("p2", "again"));
    expect(results(events)).toEqual(["p1:turn", "p2:turn"]);
  });

  it.each(["kept", "unsupported"] as const)("a %s restored draft yields one notice and is attempted once", async (outcome) => {
    const { session, agent, events, discards } = await setup(async () => outcome);
    await session.prompt(prompt("p1"));
    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    await observeIdle(session, [1200, 2400, 4000, 9000]);
    await flush();
    expect(discards).toEqual(["hello"]);
    const notices = events.flatMap((e) => e.type === "session.notice" && e.notice.id === "restored-prompt" ? [e.notice] : []);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.description).toMatch(/clear the input box.*Open in terminal/);
    expect(turnStates(events)).toEqual(["started", "canceled"]);
  });

  it("an adapter without the hook gives the notice", async () => {
    const { session, agent, events } = await setup();
    await session.prompt(prompt("p1"));
    await session.interrupt("stop-1");
    agent.agent_status = "idle";
    await observeIdle(session, [1200, 2400]);
    await flush();
    expect(noticeIds(events).filter((id) => id === "restored-prompt")).toHaveLength(1);
  });
});

describe("interrupted idle-settle classification & failed transcript reads (#442)", () => {
  const makeSnapshot = (overrides: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot => ({
    items: [
      { type: "user_message", id: "u0", text: "old" },
      { type: "assistant_message", id: "a0", text: "old reply" },
    ],
    timestamps: {},
    turnState: "working",
    chainHead: "t1",
    chainIds: ["u0", "a0", "u1", "t1"],
    extendsPrevious: () => true,
    ...overrides,
  });

  it("classifies all four evidence states (mid-turn, unanswered, missing, failed/unknown) truthfully", () => {
    const prev = new Set(["u0"]);
    const midTurnSnap = makeSnapshot({
      items: [
        { type: "user_message", id: "u0", text: "old" },
        { type: "user_message", id: "u1", text: "current" },
        { type: "reasoning", id: "r1", text: "thinking" },
      ],
      chainHead: "r1",
    });
    expect(latestNewUserItem(midTurnSnap, prev)?.id).toBe("u1");
    expect(
      classifyInterruptedSettle({
        snapshot: midTurnSnap,
        transcriptReadFailed: false,
        hasPendingPrompt: true,
        previousUserIds: prev,
        adapterLabel: "Fake",
        adapterCanDiscardRestoredPrompt: false,
      }),
    ).toEqual({
      notification: { id: "u1:interrupted", message: "Stopped Fake — turn interrupted." },
      discardRestoredPrompt: false,
    });
    // Even if an adapter implements discardRestoredPrompt, a mid-turn cancel never touches the input box.
    expect(
      classifyInterruptedSettle({
        snapshot: midTurnSnap,
        transcriptReadFailed: false,
        hasPendingPrompt: true,
        previousUserIds: prev,
        adapterLabel: "Fake",
        adapterCanDiscardRestoredPrompt: true,
      }).discardRestoredPrompt,
    ).toBe(false);

    // Trailing unanswered user row keeps pre-reply note and adapter-gated discard behavior.
    const unansweredSnap = makeSnapshot({
      items: [
        { type: "user_message", id: "u0", text: "old" },
        { type: "user_message", id: "u1", text: "current" },
      ],
      chainHead: "u1",
    });
    expect(
      classifyInterruptedSettle({
        snapshot: unansweredSnap,
        transcriptReadFailed: false,
        hasPendingPrompt: true,
        previousUserIds: prev,
        adapterLabel: "Fake",
        adapterCanDiscardRestoredPrompt: false,
      }),
    ).toEqual({
      notification: {
        id: "u1:interrupted",
        message: "Stopped before Fake replied — this prompt was interrupted and may still be in the terminal input box.",
      },
      discardRestoredPrompt: false,
    });
    expect(
      classifyInterruptedSettle({
        snapshot: unansweredSnap,
        transcriptReadFailed: false,
        hasPendingPrompt: true,
        previousUserIds: prev,
        adapterLabel: "Fake",
        adapterCanDiscardRestoredPrompt: true,
      }).discardRestoredPrompt,
    ).toBe(true);

    // No new user row -> honest uncertainty.
    const missingSnap = makeSnapshot({ turnState: "idle", chainHead: "a0" });
    expect(latestNewUserItem(missingSnap, prev)).toBeNull();
    expect(
      classifyInterruptedSettle({
        snapshot: missingSnap,
        transcriptReadFailed: false,
        hasPendingPrompt: true,
        previousUserIds: prev,
        adapterLabel: "Fake",
        adapterCanDiscardRestoredPrompt: false,
      }),
    ).toEqual({ notification: null, discardRestoredPrompt: true });

    // Failed read / unreadable / unknown / null snapshot -> ALWAYS stays uncertain, never claims delivery.
    for (const [snapshot, transcriptReadFailed] of [
      [midTurnSnap, true],
      [null, false],
      [{ ...midTurnSnap, unreadable: "oversized" as const }, false],
      [{ ...midTurnSnap, turnState: "unknown" as const }, false],
    ] as const) {
      expect(latestNewUserItem(snapshot, prev, { transcriptReadFailed })).toBeNull();
      expect(
        classifyInterruptedSettle({
          snapshot,
          transcriptReadFailed,
          hasPendingPrompt: true,
          previousUserIds: prev,
          adapterLabel: "Fake",
          adapterCanDiscardRestoredPrompt: false,
        }),
      ).toEqual({ notification: null, discardRestoredPrompt: true });
    }
  });

  it("keeps the uncertain restored-prompt notice when a transcript read fails before idle-settle", async () => {
    const { session, store, agent, events } = await setup();
    await session.prompt(prompt("p-fail", "hello"));
    store.append({ id: "u1", kind: "user", text: "hello" });
    store.append({ id: "a1", kind: "assistant", text: "partial", end: "unknown" });
    agent.agent_status = "working";
    await session.live.reconcile();

    await session.interrupt("stop-fail");
    // Simulate a failed transcript read (reader throws -> resync marks transcriptReadFailed = true),
    // then reader detaches while backend settles idle after transcriptIdleSettleMs.
    const failingReader = {
      snapshot: async () => {
        throw new Error("EIO: transcript read failed");
      },
      subscribe: () => () => {},
      close: () => {},
    };
    session.state.reader?.close();
    session.state.reader = failingReader;
    const resynced = await session.live.resync();
    expect(resynced.status).toBe("unknown");
    expect(session.live.transcriptReadFailed).toBe(true);

    // Without a fresh successful read, settling the interrupted turn MUST keep honest uncertainty.
    session.state.reader = null;
    agent.agent_status = "idle";
    await session.live.reconcile();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 3_500);
      await session.live.reconcile();
    } finally {
      vi.useRealTimers();
    }
    await new Promise((r) => setTimeout(r, 10));

    expect(turnStates(events)).toEqual(["started", "canceled"]);
    expect(events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "restored-prompt" ? [e.notice.title] : []))).toEqual([
      "Fake may not have received your message",
    ]);
    expect(events.filter((e) => e.type === "timeline.item" && e.item.type === "notification")).toEqual([]);
  });
});
