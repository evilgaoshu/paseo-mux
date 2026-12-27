import { describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { bindingOf } from "../server/binding.js";
import { ENDED_STEER_MAX_AGE_MS, ENDED_STEER_PRIOR_QUIET_MS, EndedTurnLedger } from "../server/ended-turn-ledger.js";
import { observability } from "../server/observability.js";
import { MuxHarnessSession } from "../server/session.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { HarnessAdapter, PromptDelivery } from "../server/harness/types.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

// #504: Paseo asks for a steer while it still shows turn X as running; X ended a moment earlier. Paseo takes only a
// `steer` result for X as "delivered, do not send again" (anything else makes it throw "Active turn changed before
// steering could be delivered" or send the message twice), so a steer that reaches a completed turn is delivered as a
// new turn with every normal check and answered `steer` for X once it is accepted.

const baseConfig: ProviderSessionConfig = {
  cwd: "/work", env: { PASEO_AGENT_ID: "agent-ended" }, mcpServers: {}, settings: {}, persist: true,
};

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1", pane_id: "hc:t1", agent: FAKE_HARNESS_ID, name: "demo", cwd: "/work", foreground_cwd: "/work",
    title: null, terminal_title: null, terminal_title_stripped: null, display_agent: "fake", agent_status: "idle",
    screen_detection_skipped: false, state_labels: {}, tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "hc:ws:1", tab_id: "hc:tab:1", focused: true, launch_pending: false, interactive_ready: true,
    state_change_seq: 1, completion_seq: 0, revision: 1, ...overrides,
  };
}

interface Rig {
  session: MuxHarnessSession;
  events: ProviderEvent[];
  submissions: Array<{ text: string; delivery?: string }>;
  transcript: FakeTranscript;
  clock: { now: number };
  /** Runs inside the steer's first backend listing, i.e. while the steer is being admitted. */
  duringAdmission: { run: (() => Promise<void>) | null; /** Which listing runs it (1 = the first). */ at: number };
  /** Runs inside `submitPrompt` before returning `outcome.next` (one-shot, cleared when invoked). */
  duringSubmit: { run: (() => Promise<void>) | null };
  /** Synchronous hook invoked for every emitted provider event. */
  onEvent: { run: ((e: ProviderEvent) => void) | null };
  outcome: { next: PromptDelivery };
  setAgent(overrides: Partial<AgentInfo>): void;
  /** The agent finishes the running turn and the session observes it. */
  finishTurn(seq: number): Promise<void>;
  startTurn(id: string, text: string, seq: number): Promise<void>;
}

async function rig(): Promise<Rig> {
  const transcript = new FakeTranscript();
  transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
  let currentAgent = makeAgent();
  const clock = { now: 1_700_000_000_000 };
  const submissions: Rig["submissions"] = [];
  const outcome = { next: { type: "accepted" } as PromptDelivery };
  const duringAdmission: Rig["duringAdmission"] = { run: null, at: 1 };
  const duringSubmit: Rig["duringSubmit"] = { run: null };
  const onEvent: Rig["onEvent"] = { run: null };
  let listings = 0;
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter(transcript),
    supportsSteer: true,
    classifySlashInput: (text) => (text.startsWith("/local") ? "local" : null),
    submitPrompt: async (_t, text, ctx) => {
      submissions.push({ text, delivery: ctx.delivery });
      const hook = duringSubmit.run;
      if (hook) { duringSubmit.run = null; await hook(); }
      return outcome.next;
    },
  };
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("s-ended", bindingOf(currentAgent, adapter), {
    adapter,
    listAgents: async () => {
      const hook = duringAdmission.run;
      if (hook && ++listings >= duringAdmission.at) { duringAdmission.run = null; listings = 0; await hook(); }
      return [currentAgent];
    },
    request: mockBackendRequest(async (method) => method === "pane.process_info"
      ? { type: "pane_process_info", process_info: { pane_id: "hc:t1", foreground_process_group_id: 77, tty: "/dev/pts/1", foreground_processes: [{ pid: 77, name: "fake" }] } }
      : {}),
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (e) => { events.push(e); onEvent.run?.(e); },
    now: () => clock.now,
  });
  await session.open(baseConfig, "skip");
  const r: Rig = {
    session, events, submissions, transcript, clock, duringAdmission, duringSubmit, onEvent, outcome,
    setAgent: (o) => { currentAgent = makeAgent(o); },
    finishTurn: async (seq) => {
      currentAgent = makeAgent({ agent_status: "idle", state_change_seq: seq, completion_seq: seq });
      transcript.append({ id: `a${seq}`, kind: "assistant", text: `done ${seq}` });
      await session.live.reconcile();
    },
    startTurn: async (id, text, seq) => {
      await session.prompt({ clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } });
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: seq });
      transcript.append({ id: `u${seq}`, kind: "user", text });
      await session.live.reconcile();
    },
  };
  return r;
}

const steer = (r: Rig, id: string, text = "next") =>
  r.session.prompt({ clientMessageId: id, delivery: "steer", input: { type: "message", content: [{ type: "text", text }] } });

const resultOf = (r: Rig, id: string) =>
  r.events.filter((e) => e.type === "session.prompt_result" && e.clientMessageId === id).map((e) => (e as Extract<ProviderEvent, { type: "session.prompt_result" }>).result);

const turnEvents = (r: Rig) =>
  r.events.filter((e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn").map((e) => `${e.state}:${e.turnId}`);

describe("EndedTurnLedger", () => {
  it("names only a completed turn that is recent and not crowded by an earlier one", () => {
    const l = new EndedTurnLedger();
    expect(l.steerTarget(0)).toBeNull();
    l.note("t1", "completed", 10_000);
    expect(l.steerTarget(10_000)).toBe("t1");
    expect(l.steerTarget(10_000, "t1")).toBe("t1");
    expect(l.steerTarget(10_000, "other")).toBeNull();
    expect(l.steerTarget(10_000 + ENDED_STEER_MAX_AGE_MS)).toBe("t1");
    expect(l.steerTarget(10_001 + ENDED_STEER_MAX_AGE_MS)).toBeNull();
    l.note("t2", "completed", 10_000 + ENDED_STEER_PRIOR_QUIET_MS - 1);
    expect(l.steerTarget(10_000 + ENDED_STEER_PRIOR_QUIET_MS)).toBeNull();
    l.note("t3", "completed", 10_000 + 10 * ENDED_STEER_PRIOR_QUIET_MS);
    expect(l.steerTarget(10_000 + 10 * ENDED_STEER_PRIOR_QUIET_MS)).toBe("t3");
    for (const state of ["canceled", "failed"] as const) {
      l.note("t4", state, 10_000 + 20 * ENDED_STEER_PRIOR_QUIET_MS);
      expect(l.steerTarget(10_000 + 20 * ENDED_STEER_PRIOR_QUIET_MS)).toBeNull();
    }
  });
});

describe("a steer that reaches a turn which has just ended (#504)", () => {
  it("delivers it as a new turn once and answers `steer` for the ended turn when the turn ends during admission", async () => {
    const r = await rig();
    try {
      await r.startTurn("turn-1", "task", 2);
      const turnX = r.session.state.tracker.activeTurn!;
      r.duringAdmission.run = () => r.finishTurn(3);
      await steer(r, "steer-1", "follow up");

      expect(r.submissions).toEqual([{ text: "task", delivery: "auto" }, { text: "follow up", delivery: "auto" }]);
      expect(resultOf(r, "steer-1")).toEqual([{ type: "steer", turnId: turnX }]);
      // Paseo sees the end, then the answer, then the new turn the message started.
      const newTurn = r.session.state.tracker.activeTurn!;
      expect(newTurn).toBeTruthy();
      expect(newTurn).not.toBe(turnX);
      const order = r.events.flatMap((e) =>
        e.type === "session.turn" ? [`${e.state}:${e.turnId}`] : e.type === "session.prompt_result" && e.clientMessageId === "steer-1" ? ["result"] : []);
      expect(order.slice(-3)).toEqual([`completed:${turnX}`, "result", `started:${newTurn}`]);
      // The queue pill is for text the agent holds back; this one is a turn of its own.
      expect(r.session.state.pendingSteers).toEqual([]);

      // The new turn is an ordinary one: it ends and a following message goes out normally.
      await r.finishTurn(4);
      expect(r.session.state.tracker.activeTurn).toBeNull();
      expect(turnEvents(r).at(-1)).toBe(`completed:${newTurn}`);
      await r.session.prompt({ clientMessageId: "after", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "after" }] } });
      expect(resultOf(r, "after")).toMatchObject([{ type: "turn" }]);
    } finally { r.session.close(); }
  });

  it("does the same when the turn had already ended before the steer arrived", async () => {
    const r = await rig();
    try {
      await r.startTurn("turn-1", "task", 2);
      const turnX = r.session.state.tracker.activeTurn!;
      await r.finishTurn(3);
      expect(r.session.state.tracker.activeTurn).toBeNull();
      r.clock.now += 300;
      await steer(r, "steer-1", "follow up");
      expect(r.submissions.at(-1)).toEqual({ text: "follow up", delivery: "auto" });
      expect(resultOf(r, "steer-1")).toEqual([{ type: "steer", turnId: turnX }]);
    } finally { r.session.close(); }
  });

  it("does not write a second time for a duplicate of the same clientMessageId", async () => {
    const r = await rig();
    try {
      await r.startTurn("turn-1", "task", 2);
      r.duringAdmission.run = () => r.finishTurn(3);
      await steer(r, "steer-1", "follow up");
      const writes = r.submissions.length;
      await steer(r, "steer-1", "follow up");
      expect(r.submissions).toHaveLength(writes);
      // While the new turn runs the duplicate is answered from its record, and once it ended `completed` as completed.
      expect(resultOf(r, "steer-1").at(-1)).toMatchObject({ type: "steer" });
      await r.finishTurn(4);
      await steer(r, "steer-1", "follow up");
      expect(r.submissions).toHaveLength(writes);
      expect(resultOf(r, "steer-1").at(-1)).toEqual({ type: "completed" });
    } finally { r.session.close(); }
  });

  describe("refuses with nothing written", () => {
    const refused = async (r: Rig, id = "steer-x") => {
      const writes = r.submissions.length;
      await steer(r, id);
      expect(r.submissions).toHaveLength(writes);
      const [res] = resultOf(r, id);
      expect(res).toMatchObject({ type: "failed", error: { code: "not_written" } });
    };

    it("when the turn was stopped (canceled)", async () => {
      const r = await rig();
      try {
        await r.startTurn("turn-1", "task", 2);
        r.session.state.tracker.observeNativeTurnEnd("aborted");
        expect(turnEvents(r).at(-1)).toMatch(/^canceled:/);
        await r.finishTurn(3); // the agent is idle and its transcript settled: only the Stop stands in the way
        await refused(r);
      } finally { r.session.close(); }
    });

    it("when the agent is working again or blocked", async () => {
      for (const status of ["working", "blocked"] as const) {
        const r = await rig();
        try {
          await r.startTurn("turn-1", "task", 2);
          r.duringAdmission.run = async () => { await r.finishTurn(3); r.setAgent({ agent_status: status, state_change_seq: 4, completion_seq: 3 }); };
          await refused(r);
        } finally { r.session.close(); }
      }
    });

    it("when the turn ended too long ago for Paseo to still be behind", async () => {
      const r = await rig();
      try {
        await r.startTurn("turn-1", "task", 2);
        await r.finishTurn(3);
        r.clock.now += ENDED_STEER_MAX_AGE_MS + 1;
        await refused(r);
      } finally { r.session.close(); }
    });

    it("when another turn ended just before it, so Paseo might mean that one", async () => {
      const r = await rig();
      try {
        await r.startTurn("turn-1", "task", 2);
        await r.finishTurn(3);
        r.clock.now += 100;
        await r.startTurn("turn-2", "task two", 4);
        r.clock.now += 100;
        await r.finishTurn(5);
        await refused(r);
      } finally { r.session.close(); }
    });

    it("a slash command that only runs when idle, which a steer never was", async () => {
      const r = await rig();
      try {
        await r.startTurn("turn-1", "task", 2);
        r.duringAdmission.run = () => r.finishTurn(3);
        const writes = r.submissions.length;
        await steer(r, "steer-slash", "/local now");
        expect(r.submissions).toHaveLength(writes);
        expect(resultOf(r, "steer-slash")).toMatchObject([{ type: "failed", error: { code: "not_written" } }]);
      } finally { r.session.close(); }
    });
  });

  describe("reports the delivery as it happened", () => {
    const ended = async (outcome: PromptDelivery) => {
      const r = await rig();
      await r.startTurn("turn-1", "task", 2);
      r.outcome.next = outcome;
      r.duringAdmission.run = () => r.finishTurn(3);
      await steer(r, "steer-1", "follow up");
      return r;
    };

    it("a definite rejection is not_written and the same id may be sent again", async () => {
      const r = await ended({ type: "rejected", message: "Agent has a draft" });
      try {
        expect(resultOf(r, "steer-1")).toMatchObject([{ type: "failed", error: { code: "not_written" } }]);
        r.outcome.next = { type: "accepted" };
        r.clock.now += 100;
        await steer(r, "steer-1", "follow up");
        expect(resultOf(r, "steer-1").at(-1)).toMatchObject({ type: "steer" });
        expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(2);
      } finally { r.session.close(); }
    });

    it("written_not_submitted stays written_not_submitted and is never resent", async () => {
      const r = await ended({ type: "written_not_submitted", message: "typed, Enter not sent" });
      try {
        expect(resultOf(r, "steer-1")).toMatchObject([{ type: "failed", error: { code: "written_not_submitted" } }]);
        await steer(r, "steer-1", "follow up");
        expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(1);
      } finally { r.session.close(); }
    });

    it("an uncertain delivery is never reported as accepted", async () => {
      const r = await ended({ type: "uncertain", message: "no confirmation" });
      try {
        const results = resultOf(r, "steer-1");
        expect(results).toMatchObject([{ type: "failed", error: { code: "delivery_uncertain" } }]);
        await steer(r, "steer-1", "follow up");
        expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(1);
      } finally { r.session.close(); }
    });
  });

  it("delivers a message with an image once as a new turn when the turn ends while the image is saved", async () => {
    const r = await rig();
    try {
      await r.startTurn("turn-1", "task", 2);
      const turnX = r.session.state.tracker.activeTurn!;
      r.duringAdmission.at = 2; // the second listing is the check after the image was written to disk
      r.duringAdmission.run = () => r.finishTurn(3);
      await r.session.prompt({
        clientMessageId: "steer-img",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "look" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] },
      });
      expect(r.submissions.filter((s) => s.text.includes("look"))).toHaveLength(1);
      expect(r.submissions.at(-1)?.delivery).toBe("auto");
      expect(resultOf(r, "steer-img")).toEqual([{ type: "steer", turnId: turnX }]);
    } finally { r.session.close(); }
  });

  it("a Stop on the turn it started ends it as canceled, and a message sent right after is refused", async () => {
    const r = await rig();
    try {
      await r.startTurn("turn-1", "task", 2);
      r.duringAdmission.run = () => r.finishTurn(3);
      await steer(r, "steer-1", "follow up");
      const started = r.session.state.tracker.activeTurn!;
      r.clock.now += 1_000;
      r.session.state.tracker.interruptRequested();
      r.session.state.tracker.observeNativeTurnEnd("aborted");
      expect(turnEvents(r).at(-1)).toBe(`canceled:${started}`);
      await r.finishTurn(5);
      const writes = r.submissions.length;
      r.clock.now += 100;
      await steer(r, "steer-after-stop", "surprise");
      expect(r.submissions).toHaveLength(writes);
      expect(resultOf(r, "steer-after-stop")).toMatchObject([{ type: "failed", error: { code: "not_written" } }]);
    } finally { r.session.close(); }
  });

  it("does not release the admission of a message that started as soon as this one was delivered", async () => {
    const r = await rig();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      await r.startTurn("turn-1", "task", 2);
      r.duringAdmission.run = () => r.finishTurn(3);
      const first = steer(r, "steer-1", "follow up");
      for (let i = 0; i < 100_000 && r.session.state.admitting; i++) await Promise.resolve();
      expect(resultOf(r, "steer-1")).toMatchObject([{ type: "steer" }]);
      // The very first moment another message can be admitted: it must keep its reservation while it is being checked.
      r.duringAdmission.run = () => gate;
      const second = steer(r, "steer-2", "second");
      expect(r.session.state.admitting).toBe(true);
      await first;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(r.session.state.admitting).toBe(true);
      await steer(r, "steer-3", "third");
      expect(r.submissions.some((s) => s.text === "third")).toBe(false);
      expect(resultOf(r, "steer-3")).toMatchObject([{ type: "failed", error: { code: "not_written" } }]);
      release();
      await second;
      expect(r.session.state.admitting).toBe(false);
    } finally { release(); r.session.close(); }
  });

  it("still steers into a turn that is running, as before", async () => {
    const r = await rig();
    try {
      await r.startTurn("turn-1", "task", 2);
      const turnX = r.session.state.tracker.activeTurn!;
      await steer(r, "steer-1", "focus on tests");
      expect(r.submissions.at(-1)).toEqual({ text: "focus on tests", delivery: "steer" });
      expect(resultOf(r, "steer-1")).toEqual([{ type: "steer", turnId: turnX }]);
      expect(r.session.state.pendingSteers).toHaveLength(1);
    } finally { r.session.close(); }
  });

  describe("concurrent duplicate of an ended-turn steer", () => {
    it.each(["before_arrival", "during_admission"] as const)(
      "replays the new turn (not delivery_uncertain) when turn ends %s",
      async (when) => {
        const r = await rig();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        try {
          await r.startTurn("turn-1", "task", 2);
          const turnX = r.session.state.tracker.activeTurn!;
          if (when === "before_arrival") {
            await r.finishTurn(3);
            r.clock.now += 200;
          } else {
            r.duringAdmission.run = () => r.finishTurn(3);
          }
          r.duringSubmit.run = () => gate;

          const replaysBefore = observability.snapshot()?.delivery?.byReason?.ended_turn_replay ?? 0;
          const p1 = steer(r, "steer-dup", "follow up");
          const p2 = steer(r, "steer-dup", "follow up");
          release();
          await Promise.all([p1, p2]);

          const turnY = r.session.state.tracker.activeTurn!;
          expect(turnY).toBeTruthy();
          expect(turnY).not.toBe(turnX);
          expect(r.submissions.filter((s) => s.text === "follow up")).toEqual([{ text: "follow up", delivery: "auto" }]);
          expect(resultOf(r, "steer-dup")).toEqual([
            { type: "steer", turnId: turnX },
            { type: "steer", turnId: turnY },
          ]);
          expect(observability.snapshot()?.delivery?.byReason?.ended_turn_replay ?? 0).toBe(replaysBefore);

          // Subsequent cached duplicate while Y is active matches the concurrent duplicate, and after Y completes replays completed.
          await steer(r, "steer-dup", "follow up");
          expect(resultOf(r, "steer-dup").at(-1)).toEqual({ type: "steer", turnId: turnY });
          await r.finishTurn(4);
          await steer(r, "steer-dup", "follow up");
          expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(1);
          expect(resultOf(r, "steer-dup").at(-1)).toEqual({ type: "completed" });
        } finally { release(); r.session.close(); }
      },
    );

    it.each(["completed", "failed", "canceled"] as const)(
      "reflects the new turn's real end state (%s) when it ends before the concurrent waiter runs",
      async (endState) => {
        const r = await rig();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        try {
          await r.startTurn("turn-1", "task", 2);
          const turnX = r.session.state.tracker.activeTurn!;
          await r.finishTurn(3);
          r.clock.now += 200;
          r.duringSubmit.run = () => gate;

          const replaysBefore = observability.snapshot()?.delivery?.byReason?.ended_turn_replay ?? 0;
          const p1 = steer(r, "steer-fast-end", "follow up");
          const p2 = steer(r, "steer-fast-end", "follow up");

          // Trigger the new turn's end synchronously on `session.turn started`, before p2's microtask executes.
          r.onEvent.run = (e) => {
            if (e.type !== "session.turn" || e.state !== "started" || e.turnId === turnX) return;
            r.onEvent.run = null;
            if (endState === "completed") r.session.state.tracker.observeNativeTurnEnd("completed");
            else if (endState === "canceled") r.session.state.tracker.observeNativeTurnEnd("aborted");
            else r.session.freeze("Agent replaced", "The bound foreground agent changed.");
          };
          release();
          await Promise.all([p1, p2]);

          const results = resultOf(r, "steer-fast-end");
          expect(results).toHaveLength(2);
          expect(results[0]).toEqual({ type: "steer", turnId: turnX });
          if (endState === "completed") {
            expect(results[1]).toEqual({ type: "completed" });
            expect(observability.snapshot()?.delivery?.byReason?.ended_turn_replay ?? 0).toBe(replaysBefore);
          } else if (endState === "failed") {
            expect(results[1]).toEqual({
              type: "failed",
              error: {
                message: "This message was already handled and its turn failed: The bound foreground agent changed. It was not sent again.",
                code: "delivery_uncertain",
              },
            });
          } else {
            expect(results[1]).toEqual({
              type: "failed",
              error: {
                message: "This message was already handled and its turn was canceled. It was not sent again.",
                code: "delivery_uncertain",
              },
            });
          }
        } finally { release(); r.session.close(); }
      },
    );

    it("coalesces uncertain delivery to delivery_uncertain without resending, and keeps not_written retryable", async () => {
      // A. Uncertain delivery
      {
        const r = await rig();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        try {
          await r.startTurn("turn-1", "task", 2);
          r.outcome.next = { type: "uncertain", message: "no confirmation" };
          r.duringAdmission.run = () => r.finishTurn(3);
          r.duringSubmit.run = () => gate;

          const p1 = steer(r, "steer-unc-dup", "follow up");
          const p2 = steer(r, "steer-unc-dup", "follow up");
          release();
          await Promise.all([p1, p2]);

          const results = resultOf(r, "steer-unc-dup");
          expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(1);
          expect(results).toHaveLength(2);
          expect(results[0]).toMatchObject({ type: "failed", error: { code: "delivery_uncertain" } });
          expect(results[1]).toEqual(results[0]);

          await steer(r, "steer-unc-dup", "follow up");
          expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(1);
          expect(resultOf(r, "steer-unc-dup")[2]).toEqual(results[0]);
        } finally { release(); r.session.close(); }
      }

      // B. Definite rejection (not_written): concurrent duplicates both get not_written, and retry proceeds.
      {
        const r = await rig();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        try {
          await r.startTurn("turn-1", "task", 2);
          const turnX = r.session.state.tracker.activeTurn!;
          r.outcome.next = { type: "rejected", message: "Agent has a draft" };
          r.duringAdmission.run = () => r.finishTurn(3);
          r.duringSubmit.run = () => gate;

          const p1 = steer(r, "steer-nw-dup", "follow up");
          const p2 = steer(r, "steer-nw-dup", "follow up");
          release();
          await Promise.all([p1, p2]);

          const batch = resultOf(r, "steer-nw-dup");
          expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(1);
          expect(batch).toEqual([
            { type: "failed", error: { message: "Agent has a draft", code: "not_written" } },
            { type: "failed", error: { message: "Agent has a draft", code: "not_written" } },
          ]);

          r.outcome.next = { type: "accepted" };
          r.clock.now += 100;
          await steer(r, "steer-nw-dup", "follow up");
          expect(r.submissions.filter((s) => s.text === "follow up")).toHaveLength(2);
          expect(resultOf(r, "steer-nw-dup").at(-1)).toEqual({ type: "steer", turnId: turnX });
        } finally { release(); r.session.close(); }
      }
    });

    it("clears endedSteer before releasing admitting so an immediate auto fallback retry is not misreported as a steer", async () => {
      const r = await rig();
      try {
        await r.startTurn("turn-1", "task", 2);
        r.outcome.next = { type: "rejected", message: "Agent has a draft" };
        r.duringAdmission.run = () => r.finishTurn(3);
        const first = steer(r, "steer-leak", "follow up");
        for (let i = 0; i < 100_000 && r.session.state.admitting; i++) await Promise.resolve();
        expect(resultOf(r, "steer-leak")).toMatchObject([{ type: "failed", error: { code: "not_written" } }]);

        // Immediately retry the same id as an ordinary auto prompt (daemon steer->auto fallback) before `first`'s
        // outer `admit` finally runs: it must return `{ type: "turn" }`, not a stale ended-turn steer.
        r.outcome.next = { type: "accepted" };
        const retry = r.session.prompt({
          clientMessageId: "steer-leak",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "follow up" }] },
        });
        await Promise.all([first, retry]);
        expect(resultOf(r, "steer-leak").at(-1)).toMatchObject({ type: "turn" });
      } finally { r.session.close(); }
    });
  });
});
