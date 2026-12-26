import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { HarnessAdapter, PromptDelivery, PromptErrorCode } from "../server/harness/types.js";
import { MAX_PROMPT_RESULT_CACHE } from "../server/prompt-idempotency.js";
import { createMuxProvider } from "../server/provider.js";
import { MuxHarnessSession } from "../server/session.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X7cAAAAASUVORK5CYII=";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-idemp" },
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

function textPrompt(
  clientMessageId: string,
  text = "hello",
  delivery: "auto" | "steer" = "auto",
): ProviderPrompt {
  return {
    clientMessageId,
    delivery,
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

type PromptResultEvent = Extract<ProviderEvent, { type: "session.prompt_result" }>;

const promptResultsOf = (events: ProviderEvent[], clientMessageId?: string): PromptResultEvent[] =>
  events.filter(
    (e): e is PromptResultEvent =>
      e.type === "session.prompt_result" &&
      (clientMessageId === undefined || e.clientMessageId === clientMessageId),
  );

const sessions: MuxHarnessSession[] = [];
const tempDirs: string[] = [];
const savedXdgState = process.env.XDG_STATE_HOME;

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  vi.useRealTimers();
  if (savedXdgState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = savedXdgState;
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RigOptions {
  supportsSteer?: boolean;
  imagePasteMode?: HarnessAdapter["imagePasteMode"];
  checkPromptInput?: HarnessAdapter["checkPromptInput"];
  submitPrompt?: HarnessAdapter["submitPrompt"];
  promptResultCacheSize?: number;
  promptSettleMs?: number;
  capabilities?: (paneId?: string) => BackendCapabilities;
  agentOverrides?: Partial<AgentInfo>;
  onRequest?: (method: string, params?: Record<string, unknown>) => Promise<unknown> | undefined;
  listAgents?: () => Promise<AgentInfo[]>;
}

async function setupRig(opts: RigOptions = {}) {
  const transcript = new FakeTranscript();
  transcript.set([
    { id: "u0", kind: "user", text: "init" },
    { id: "a0", kind: "assistant", text: "ready" },
  ]);
  let agent = makeAgent({ agent_status: "idle", ...opts.agentOverrides });
  let proc = { pid: 100, name: "fake" };
  const submissions: Array<{ text: string; clientMessageId?: string; delivery?: string }> = [];
  const sentReqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const events: ProviderEvent[] = [];

  const base = makeFakeAdapter(transcript);
  const adapter: HarnessAdapter = {
    ...base,
    supportsSteer: opts.supportsSteer ?? true,
    ...(opts.imagePasteMode ? { imagePasteMode: opts.imagePasteMode } : {}),
    ...(opts.checkPromptInput ? { checkPromptInput: opts.checkPromptInput } : {}),
    submitPrompt: opts.submitPrompt
      ? async (target, text, ctx) => {
          submissions.push({ text, clientMessageId: ctx.clientMessageId, delivery: ctx.delivery });
          return opts.submitPrompt!(target, text, ctx);
        }
      : async (_target, text, ctx): Promise<PromptDelivery> => {
          submissions.push({ text, clientMessageId: ctx.clientMessageId, delivery: ctx.delivery });
          return { type: "accepted" };
        },
  };

  const session = new MuxHarnessSession("s-idemp", bindingOf(agent, adapter), {
    adapter,
    imagePasteSettleMs: 0,
    ...(opts.promptSettleMs !== undefined ? { promptSettleMs: opts.promptSettleMs } : {}),
    ...(opts.promptResultCacheSize !== undefined ? { promptResultCacheSize: opts.promptResultCacheSize } : {}),
    ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
    listAgents: opts.listAgents ?? (async () => [structuredClone(agent)]),
    request: mockBackendRequest(async (method, params) => {
      sentReqs.push({ method, params });
      if (opts.onRequest) {
        const custom = await opts.onRequest(method, params);
        if (custom !== undefined) return custom;
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: proc.pid,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: proc.pid, name: proc.name }],
          },
        };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent: structuredClone(agent) };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: agent.pane_id, text: "ready >" } };
      }
      if (method === "pane.guarded_send_keys") {
        return { type: "ok", mode: "best-effort" };
      }
      return { type: "ok" };
    }),
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (e) => events.push(e),
  });
  sessions.push(session);
  await session.open(baseConfig, "skip");
  await session.live.reconcile();
  events.length = 0;
  sentReqs.length = 0;

  let turnSeq = 1;
  const completeCurrentTurn = async (userText = "hello") => {
    const idx = turnSeq++;
    transcript.append({ id: `u-${idx}`, kind: "user", text: userText });
    transcript.append({ id: `a-${idx}`, kind: "assistant", text: `reply-${idx}` });
    agent = { ...agent, agent_status: "done", state_change_seq: agent.state_change_seq + 1 };
    await session.live.reconcile();
    agent = { ...agent, agent_status: "idle" };
  };

  return {
    session,
    transcript,
    events,
    submissions,
    sentReqs,
    setAgent: (patch: Partial<AgentInfo>) => { agent = { ...agent, ...patch }; },
    setStatus: (status: AgentStatus) => { agent = { ...agent, agent_status: status }; },
    setProc: (next: { pid: number; name: string }) => { proc = next; },
    completeCurrentTurn,
  };
}

describe("clientMessageId idempotency", () => {
  it("re-emits the active turn while running, and emits completed (not a stale turnId) after turn completion or freeze", async () => {
    const rig = await setupRig();

    // 1. First send delivers once.
    await rig.session.prompt(textPrompt("msg-1", "first task"));
    expect(rig.submissions).toHaveLength(1);
    const firstResult = promptResultsOf(rig.events, "msg-1");
    expect(firstResult).toHaveLength(1);
    expect(firstResult[0]!.result.type).toBe("turn");
    const turnId = firstResult[0]!.result.type === "turn" ? firstResult[0]!.result.turnId : "";
    expect(turnId).toBeTruthy();

    const turnEventsAfterFirst = rig.events.filter((e) => e.type === "session.turn").length;

    // 2. Duplicate while the first turn is still active -> NOT rejected as busy, re-emits original turn result, zero extra session.turn.
    expect(rig.session.state.tracker.activeTurn).toBe(turnId);
    await rig.session.prompt(textPrompt("msg-1", "first task"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "msg-1")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "msg-1")[1]!.result).toEqual({ type: "turn", turnId });
    expect(rig.events.filter((e) => e.type === "session.turn")).toHaveLength(turnEventsAfterFirst);

    // 2b. Steer into the active turn: duplicate while active re-emits { type: "steer", turnId }.
    rig.setStatus("working");
    rig.transcript.append({ id: "u-first", kind: "user", text: "first task" });
    await rig.session.live.reconcile();
    await rig.session.prompt(textPrompt("steer-1", "nudge", "steer"));
    expect(rig.submissions).toHaveLength(2);
    expect(promptResultsOf(rig.events, "steer-1")[0]!.result).toEqual({ type: "steer", turnId });

    await rig.session.prompt(textPrompt("steer-1", "nudge", "steer"));
    expect(rig.submissions).toHaveLength(2);
    expect(promptResultsOf(rig.events, "steer-1")[1]!.result).toEqual({ type: "steer", turnId });

    // 3. Complete the turn, then send duplicates -> NOT resent, emit { type: "completed" } instead of stale turnId.
    await rig.completeCurrentTurn("first task");
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    const turnEventsAfterComplete = rig.events.filter((e) => e.type === "session.turn").length;

    await rig.session.prompt(textPrompt("msg-1", "first task"));
    expect(rig.submissions).toHaveLength(2);
    expect(promptResultsOf(rig.events, "msg-1")).toHaveLength(3);
    expect(promptResultsOf(rig.events, "msg-1")[2]!.result).toEqual({ type: "completed" });
    expect(rig.events.filter((e) => e.type === "session.turn")).toHaveLength(turnEventsAfterComplete);

    await rig.session.prompt(textPrompt("steer-1", "nudge", "steer"));
    expect(rig.submissions).toHaveLength(2);
    expect(promptResultsOf(rig.events, "steer-1")).toHaveLength(3);
    expect(promptResultsOf(rig.events, "steer-1")[2]!.result).toEqual({ type: "completed" });

    // 4. Freeze session read-only, then duplicate still emits { type: "completed" } (checked before outcome !== "active").
    rig.session.freeze("Frozen", "Read-only now");
    await rig.session.prompt(textPrompt("msg-1", "first task"));
    expect(rig.submissions).toHaveLength(2);
    expect(promptResultsOf(rig.events, "msg-1")).toHaveLength(4);
    expect(promptResultsOf(rig.events, "msg-1")[3]!.result).toEqual({ type: "completed" });
  });

  it("coalesces 3 concurrent duplicates arriving during delivery for accepted, uncertain, and failed deliveries", async () => {
    // A. Accepted delivery: 3 concurrent calls -> 1 backend submission, all 3 emit identical { type: "turn", turnId }.
    {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const rig = await setupRig({
        submitPrompt: async () => {
          await gate;
          return { type: "accepted" };
        },
      });

      const p1 = rig.session.prompt(textPrompt("dup-ok", "run once"));
      const p2 = rig.session.prompt(textPrompt("dup-ok", "run once"));
      const p3 = rig.session.prompt(textPrompt("dup-ok", "run once"));
      await new Promise((r) => setTimeout(r, 10));
      expect(rig.submissions).toHaveLength(1);
      release();
      await Promise.all([p1, p2, p3]);

      expect(rig.submissions).toHaveLength(1);
      const res = promptResultsOf(rig.events, "dup-ok");
      expect(res).toHaveLength(3);
      expect(res[0]!.result.type).toBe("turn");
      expect(res[1]!.result).toEqual(res[0]!.result);
      expect(res[2]!.result).toEqual(res[0]!.result);
      expect(rig.events.filter((e) => e.type === "session.turn")).toHaveLength(1);
    }

    // B. Uncertain auto delivery: 3 concurrent calls -> 1 backend submission, 3 prompt_results, ONLY 1 prompt-uncertain notice.
    {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const rig = await setupRig({
        submitPrompt: async () => {
          await gate;
          return { type: "uncertain", message: "socket timed out" };
        },
      });

      const p1 = rig.session.prompt(textPrompt("dup-unc", "uncertain once"));
      const p2 = rig.session.prompt(textPrompt("dup-unc", "uncertain once"));
      const p3 = rig.session.prompt(textPrompt("dup-unc", "uncertain once"));
      await new Promise((r) => setTimeout(r, 10));
      release();
      await Promise.all([p1, p2, p3]);

      // Plus a 4th late duplicate after settling: still no extra notice and no extra submission.
      await rig.session.prompt(textPrompt("dup-unc", "uncertain once"));

      expect(rig.submissions).toHaveLength(1);
      const res = promptResultsOf(rig.events, "dup-unc");
      expect(res).toHaveLength(4);
      expect(res.every((r) => r.result.type === "turn" && r.result.turnId === (res[0]!.result as { turnId: string }).turnId)).toBe(true);
      expect(rig.events.filter((e) => e.type === "session.notice" && e.notice.id === "prompt-uncertain")).toHaveLength(1);
    }

    // C. Failed not_written delivery: concurrent duplicates coalesce to the same failure, then a later retry IS allowed!
    {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let rejectNext = true;
      const rig = await setupRig({
        submitPrompt: async () => {
          if (rejectNext) {
            await gate;
            rejectNext = false;
            return { type: "rejected", message: "Agent is temporarily busy" };
          }
          return { type: "accepted" };
        },
      });

      const p1 = rig.session.prompt(textPrompt("dup-nw", "retryable"));
      const p2 = rig.session.prompt(textPrompt("dup-nw", "retryable"));
      const p3 = rig.session.prompt(textPrompt("dup-nw", "retryable"));
      await new Promise((r) => setTimeout(r, 10));
      expect(rig.submissions).toHaveLength(1);
      release();
      await Promise.all([p1, p2, p3]);

      const firstBatch = promptResultsOf(rig.events, "dup-nw");
      expect(firstBatch).toHaveLength(3);
      for (const ev of firstBatch) {
        expect(ev.result).toEqual({
          type: "failed",
          error: { message: "Agent is temporarily busy", code: "not_written" },
        });
      }

      // Now retry with the exact same clientMessageId: MUST proceed because not_written is not cached.
      await rig.session.prompt(textPrompt("dup-nw", "retryable"));
      expect(rig.submissions).toHaveLength(2);
      const allResults = promptResultsOf(rig.events, "dup-nw");
      expect(allResults).toHaveLength(4);
      expect(allResults[3]!.result.type).toBe("turn");

      // And a further duplicate after acceptance IS cached and not resent.
      await rig.session.prompt(textPrompt("dup-nw", "retryable"));
      expect(rig.submissions).toHaveLength(2);
      expect(promptResultsOf(rig.events, "dup-nw")).toHaveLength(5);
      expect(promptResultsOf(rig.events, "dup-nw")[4]!.result).toEqual(allResults[3]!.result);
    }
  });

  it("allows daemon steer -> auto fallback retry with the same clientMessageId after not_written rejection", async () => {
    const rig = await setupRig();

    // Agent is idle: steer fails with not_written ("No active turn is running to steer").
    await rig.session.prompt(textPrompt("fallback-id", "do the thing", "steer"));
    expect(rig.submissions).toHaveLength(0);
    expect(promptResultsOf(rig.events, "fallback-id")).toEqual([
      expect.objectContaining({
        clientMessageId: "fallback-id",
        result: {
          type: "failed",
          error: { message: "No active turn is running to steer", code: "not_written" },
        },
      }),
    ]);

    // Paseo daemon immediately falls back to delivery: "auto" with the EXACT same clientMessageId.
    await rig.session.prompt(textPrompt("fallback-id", "do the thing", "auto"));
    expect(rig.submissions).toHaveLength(1);
    expect(rig.submissions[0]!.delivery).toBe("auto");
    const results = promptResultsOf(rig.events, "fallback-id");
    expect(results).toHaveLength(2);
    expect(results[1]!.result.type).toBe("turn");
  });

  it("caches written_not_submitted and delivery_uncertain failures so duplicates are never resent", async () => {
    // 1. written_not_submitted (auto)
    {
      const rig = await setupRig({
        submitPrompt: async () => ({
          type: "written_not_submitted",
          message: "Draft text was pasted into the terminal, but Enter was not sent.",
        }),
      });

      await rig.session.prompt(textPrompt("wns-1", "careful"));
      expect(rig.submissions).toHaveLength(1);
      expect(rig.session.state.pending).toBeNull();
      expect(rig.session.state.workingSeen).toBe(false);
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(promptResultsOf(rig.events, "wns-1")[0]!.result).toEqual({
        type: "failed",
        error: {
          message: "Draft text was pasted into the terminal, but Enter was not sent.",
          code: "written_not_submitted",
        },
      });

      // Duplicate with same clientMessageId MUST NOT resend and re-emits the same coded failure.
      await rig.session.prompt(textPrompt("wns-1", "careful"));
      expect(rig.submissions).toHaveLength(1);
      expect(promptResultsOf(rig.events, "wns-1")).toHaveLength(2);
      expect(promptResultsOf(rig.events, "wns-1")[1]!.result).toEqual(
        promptResultsOf(rig.events, "wns-1")[0]!.result,
      );

      // A new clientMessageId IS admitted (pending reservation was cleanly released).
      await rig.session.prompt(textPrompt("wns-2", "fresh"));
      expect(rig.submissions).toHaveLength(2);
    }

    // 1b. written_not_submitted (steer)
    {
      let nextOutcome: PromptDelivery = { type: "accepted" };
      const rig = await setupRig({
        submitPrompt: async () => nextOutcome,
      });

      await rig.session.prompt(textPrompt("t-wns-steer", "work"));
      rig.setStatus("working");
      rig.transcript.append({ id: "u-wns-steer", kind: "user", text: "work" });
      await rig.session.live.reconcile();

      nextOutcome = { type: "written_not_submitted", message: "Steer draft written; Enter was not sent." };
      await rig.session.prompt(textPrompt("steer-wns", "adjust", "steer"));
      expect(rig.submissions).toHaveLength(2);
      expect(promptResultsOf(rig.events, "steer-wns")[0]!.result).toEqual({
        type: "failed",
        error: { message: "Steer draft written; Enter was not sent.", code: "written_not_submitted" },
      });

      // Duplicate is cached and never resent even if nextOutcome would accept.
      nextOutcome = { type: "accepted" };
      await rig.session.prompt(textPrompt("steer-wns", "adjust", "steer"));
      expect(rig.submissions).toHaveLength(2);
      expect(promptResultsOf(rig.events, "steer-wns")).toHaveLength(2);
      expect(promptResultsOf(rig.events, "steer-wns")[1]!.result).toEqual(
        promptResultsOf(rig.events, "steer-wns")[0]!.result,
      );
    }

    // 2. delivery_uncertain (steer)
    {
      let nextOutcome: PromptDelivery = { type: "accepted" };
      const rig = await setupRig({
        submitPrompt: async () => nextOutcome,
      });

      // Start an active turn and mark agent working so steer is admitted.
      await rig.session.prompt(textPrompt("t-1", "start"));
      rig.setStatus("working");
      rig.transcript.append({ id: "u-start", kind: "user", text: "start" });
      await rig.session.live.reconcile();

      nextOutcome = { type: "uncertain", message: "companion socket closed" };
      await rig.session.prompt(textPrompt("steer-unc", "pivot", "steer"));
      expect(rig.submissions).toHaveLength(2);
      expect(promptResultsOf(rig.events, "steer-unc")[0]!.result).toEqual({
        type: "failed",
        error: {
          message: "Steer delivery could not be confirmed: companion socket closed",
          code: "delivery_uncertain",
        },
      });

      // Duplicate with same clientMessageId MUST NOT resend even if nextOutcome would succeed.
      nextOutcome = { type: "accepted" };
      await rig.session.prompt(textPrompt("steer-unc", "pivot", "steer"));
      expect(rig.submissions).toHaveLength(2);
      expect(promptResultsOf(rig.events, "steer-unc")).toHaveLength(2);
      expect(promptResultsOf(rig.events, "steer-unc")[1]!.result).toEqual(
        promptResultsOf(rig.events, "steer-unc")[0]!.result,
      );
    }
  });

  it("enforces bounded FIFO cache of default size 64 (evicts oldest on #65 while retaining newest 64)", async () => {
    expect(MAX_PROMPT_RESULT_CACHE).toBe(64);
    const rig = await setupRig();

    // Send 64 distinct prompts, completing each turn so the next is admitted.
    for (let i = 1; i <= 64; i++) {
      await rig.session.prompt(textPrompt(`m-${i}`, `msg ${i}`));
      await rig.completeCurrentTurn(`msg ${i}`);
    }
    expect(rig.submissions).toHaveLength(64);

    // Hit m-1 and m-2 while both are within the 64-entry cache -> zero new deliveries.
    await rig.session.prompt(textPrompt("m-1", "msg 1"));
    await rig.session.prompt(textPrompt("m-2", "msg 2"));
    expect(rig.submissions).toHaveLength(64);

    // Send #65 -> evicts m-1 (oldest inserted; reading m-1/m-2 did not refresh FIFO order).
    await rig.session.prompt(textPrompt("m-65", "msg 65"));
    await rig.completeCurrentTurn("msg 65");
    expect(rig.submissions).toHaveLength(65);

    // m-2 and m-65 are still cached -> zero new deliveries.
    await rig.session.prompt(textPrompt("m-2", "msg 2"));
    await rig.session.prompt(textPrompt("m-65", "msg 65"));
    expect(rig.submissions).toHaveLength(65);

    // m-1 was evicted -> re-sending m-1 delivers again!
    await rig.session.prompt(textPrompt("m-1", "msg 1"));
    expect(rig.submissions).toHaveLength(66);
  });

  it("preserves turn end state for a concurrent waiter even if maxResultCache evicts the record before its microtask runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const rig = await setupRig({
      promptResultCacheSize: 1,
      submitPrompt: async () => {
        await gate;
        return { type: "accepted" };
      },
    });
    const emitOrig = rig.session.emit.bind(rig.session);
    let evicted = false;
    rig.session.emit = (e) => {
      emitOrig(e);
      if (!evicted && e.type === "session.turn" && e.state === "started") {
        evicted = true;
        // End the turn so `record.end` is populated, then evict it from the 1-entry cache before p2's microtask runs.
        rig.session.state.tracker.observeNativeTurnEnd("completed");
        void rig.session.promptFailed(textPrompt("evictor", "other"), "evict cache");
      }
    };

    const p1 = rig.session.prompt(textPrompt("evict-race", "hello"));
    const p2 = rig.session.prompt(textPrompt("evict-race", "hello"));
    release();
    await Promise.all([p1, p2]);

    const results = promptResultsOf(rig.events, "evict-race");
    expect(results).toHaveLength(2);
    expect(results[0]!.result.type).toBe("turn");
    expect(results[1]!.result).toEqual({ type: "completed" });
  });

  it("does not cache or deduplicate empty or whitespace-only clientMessageId", async () => {
    const rig = await setupRig();

    for (const blankId of ["", "   "]) {
      const before = rig.submissions.length;
      await rig.session.prompt(textPrompt(blankId, "first"));
      await rig.completeCurrentTurn("first");
      await rig.session.prompt(textPrompt(blankId, "second"));
      await rig.completeCurrentTurn("second");
      expect(rig.submissions).toHaveLength(before + 2);
    }
  });

  it("does not let concurrent duplicate or fast-fail prompt calls clobber this.inFlight used by interrupt()", async () => {
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>((r) => { releaseSubmit = r; });
    const rig = await setupRig({
      submitPrompt: async () => {
        await submitGate;
        return { type: "accepted" };
      },
    });

    // Start prompt #1 (blocks inside submitPrompt).
    const p1 = rig.session.prompt(textPrompt("in-flight-1", "long task"));
    await new Promise((r) => setTimeout(r, 10));
    expect(rig.submissions).toHaveLength(1);

    // Fire a fast-fail prompt #2 (new id while admitting -> synchronous fail) AND a concurrent duplicate of #1.
    const fastFail = rig.session.prompt(textPrompt("in-flight-2", "concurrent other"));
    const duplicate = rig.session.prompt(textPrompt("in-flight-1", "long task"));
    await fastFail;
    expect(promptResultsOf(rig.events, "in-flight-2")[0]!.result).toEqual({
      type: "failed",
      error: { message: "Agent is already working", code: "not_written" },
    });

    // Now invoke interrupt() while prompt #1 is STILL awaiting submitPrompt.
    // If fastFail or duplicate clobbered `this.inFlight`, interrupt() would finish immediately without sending ctrl+c!
    const stopPromise = rig.session.interrupt("req-stop-1");
    await new Promise((r) => setTimeout(r, 15));
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(rig.events.some((e) => e.type === "request.completed" && e.requestId === "req-stop-1")).toBe(false);

    // Release prompt #1's delivery -> interrupt() now wakes up and sends ctrl+c to the active turn.
    releaseSubmit();
    await Promise.all([p1, duplicate, stopPromise]);
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(rig.events.some((e) => e.type === "request.completed" && e.requestId === "req-stop-1")).toBe(true);
  });

  it("resolves pending duplicate waiters cleanly without hanging or emitting when session.close() is called", async () => {
    const neverResolves = new Promise<PromptDelivery>(() => {});
    const rig = await setupRig({
      submitPrompt: () => neverResolves,
    });

    const p1 = rig.session.prompt(textPrompt("closing-1", "stuck"));
    const p2 = rig.session.prompt(textPrompt("closing-1", "stuck"));
    await new Promise((r) => setTimeout(r, 10));

    rig.session.close();

    // p2 MUST resolve promptly (not hang forever waiting on p1).
    await expect(
      Promise.race([
        p2.then(() => "resolved"),
        new Promise<string>((r) => setTimeout(() => r("timed-out"), 200)),
      ]),
    ).resolves.toBe("resolved");
    expect(promptResultsOf(rig.events, "closing-1")).toEqual([]);
    void p1;
  });
});

describe("ProviderError.code delivery-safety classification", () => {
  it("classifies pre-write rejections and pre-delivery throws as not_written", async () => {
    // Validation errors (empty prompt, invalid command, disconnected, read-only, pre-delivery validateAgent throw).
    let throwListAgents = false;
    const rig = await setupRig({
      listAgents: async () => {
        if (throwListAgents) throw new Error("backend list exploded");
        return [makeAgent({ agent_status: "idle" })];
      },
    });

    const expectCode = (id: string, code: PromptErrorCode) => {
      const ev = promptResultsOf(rig.events, id).at(-1);
      expect(ev?.result.type).toBe("failed");
      if (ev?.result.type === "failed") {
        expect(ev.result.error.code).toBe(code);
        expect(ev.result.error.message.length).toBeGreaterThan(0);
      }
    };

    // Empty prompt
    await rig.session.prompt(textPrompt("nw-empty", "   "));
    expectCode("nw-empty", "not_written");

    // Invalid slash command
    await rig.session.prompt({
      clientMessageId: "nw-cmd",
      delivery: "auto",
      input: { type: "command", name: "bad name", arguments: "" },
    });
    expectCode("nw-cmd", "not_written");

    // Pre-delivery unexpected throw inside validateAgent
    throwListAgents = true;
    await rig.session.prompt(textPrompt("nw-throw", "hello"));
    expectCode("nw-throw", "not_written");
    throwListAgents = false;

    // Disconnected
    rig.session.state.connected = false;
    await rig.session.prompt(textPrompt("nw-disc", "hello"));
    expectCode("nw-disc", "not_written");
    rig.session.state.connected = true;

    // Read-only
    rig.session.freeze("Frozen", "Read-only");
    await rig.session.prompt(textPrompt("nw-ro", "hello"));
    expectCode("nw-ro", "not_written");
  });

  it("classifies provider.ts Unknown session prompt error as not_written", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message"] });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    try {
      await conn.send({
        type: "session.prompt",
        sessionId: "does-not-exist",
        prompt: textPrompt("unk-sess", "hello"),
      });
      await vi.waitFor(() => expect(promptResultsOf(events, "unk-sess")).toHaveLength(1));
      expect(promptResultsOf(events, "unk-sess")[0]!.result).toEqual({
        type: "failed",
        error: { message: "Unknown session", code: "not_written" },
      });
    } finally {
      await conn.close();
    }
  });

  it("classifies mixed image+text rejection after bracketed paste as written_not_submitted and caches it", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-idemp-img-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    const rig = await setupRig({
      imagePasteMode: "bracketed-line",
      submitPrompt: async () => ({ type: "rejected", message: "Agent is blocked on approval" }),
    });

    await rig.session.prompt({
      clientMessageId: "img-mixed-rej",
      delivery: "auto",
      input: {
        type: "message",
        content: [
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          { type: "text", text: "Explain this screenshot" },
        ],
      },
    });

    expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(rig.submissions).toHaveLength(1);
    const first = promptResultsOf(rig.events, "img-mixed-rej")[0];
    expect(first?.result).toEqual({
      type: "failed",
      error: {
        message: expect.stringMatching(/Images were pasted.*Agent is blocked on approval/i),
        code: "written_not_submitted",
      },
    });

    // Duplicate MUST be served from cache without pasting or submitting again!
    await rig.session.prompt({
      clientMessageId: "img-mixed-rej",
      delivery: "auto",
      input: {
        type: "message",
        content: [
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          { type: "text", text: "Explain this screenshot" },
        ],
      },
    });
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "img-mixed-rej")).toHaveLength(2);
  });

  it("classifies steer unexpected throw after delivery starts as delivery_uncertain (and caches it)", async () => {
    let throwOnSubmit = false;
    const rig = await setupRig({
      submitPrompt: async () => {
        if (throwOnSubmit) throw new Error("socket write reset");
        return { type: "accepted" };
      },
    });

    await rig.session.prompt(textPrompt("t-steer-throw", "work"));
    rig.setStatus("working");
    rig.transcript.append({ id: "u-sw", kind: "user", text: "work" });
    await rig.session.live.reconcile();

    throwOnSubmit = true;
    await rig.session.prompt(textPrompt("steer-boom", "change course", "steer"));
    expect(rig.submissions).toHaveLength(2);
    expect(promptResultsOf(rig.events, "steer-boom")[0]!.result).toEqual({
      type: "failed",
      error: { message: "socket write reset", code: "delivery_uncertain" },
    });

    // Duplicate is cached and never re-delivered.
    throwOnSubmit = false;
    await rig.session.prompt(textPrompt("steer-boom", "change course", "steer"));
    expect(rig.submissions).toHaveLength(2);
    expect(promptResultsOf(rig.events, "steer-boom")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "steer-boom")[1]!.result).toEqual(
      promptResultsOf(rig.events, "steer-boom")[0]!.result,
    );
  });

  it("classifies bindingLost during submitPrompt as delivery_uncertain and caches it across read-only state", async () => {
    let releaseSubmit!: () => void;
    const gate = new Promise<void>((r) => { releaseSubmit = r; });
    const rig = await setupRig({
      submitPrompt: async () => {
        await gate;
        return { type: "accepted" };
      },
    });

    const p1 = rig.session.prompt(textPrompt("freeze-inflight", "hello"));
    await new Promise((r) => setTimeout(r, 10));

    // Session freezes while submitPrompt is in flight -> bindingLost emits prompt_failed with delivery_uncertain.
    rig.session.freeze("Agent replaced", "The bound foreground agent changed.");
    releaseSubmit();
    await p1;

    expect(promptResultsOf(rig.events, "freeze-inflight")).toEqual([
      expect.objectContaining({
        clientMessageId: "freeze-inflight",
        result: {
          type: "failed",
          error: {
            message: "The bound foreground agent changed.",
            code: "delivery_uncertain",
          },
        },
      }),
    ]);

    // Duplicate after freeze re-emits delivery_uncertain (NOT a generic read-only not_written error!).
    await rig.session.prompt(textPrompt("freeze-inflight", "hello"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "freeze-inflight")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "freeze-inflight")[1]!.result).toEqual(
      promptResultsOf(rig.events, "freeze-inflight")[0]!.result,
    );
  });

  it("sets code: delivery_uncertain on session.turn failed when an uncertain auto delivery settles as failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const rig = await setupRig({
      submitPrompt: async () => ({
        type: "uncertain",
        message: new BackendError("agent_prompt_stalled", "stalled").message,
      }),
    });

    await rig.session.prompt(textPrompt("unc-settle", "maybe arrived"));
    expect(rig.session.state.tracker.isUncertain).toBe(true);

    // Idle continuously past the 15s uncertainSettleMs window -> session.turn failed carries code: delivery_uncertain.
    await rig.session.live.reconcile();
    vi.setSystemTime(Date.now() + 16_000);
    await rig.session.live.reconcile();

    const failedTurn = rig.events.find((e) => e.type === "session.turn" && e.state === "failed");
    expect(failedTurn).toMatchObject({
      type: "session.turn",
      state: "failed",
      error: {
        message: expect.stringMatching(/could not confirm the prompt/i),
        code: "delivery_uncertain",
      },
    });
  });

  it("classifies partial bracketed image paste failure on steer as delivery_uncertain and caches it", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-idemp-partial-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    let pasteCalls = 0;
    const rig = await setupRig({
      imagePasteMode: "bracketed-each",
      onRequest: async (method) => {
        if (method === "pane.send_text") {
          pasteCalls++;
          if (pasteCalls === 2) throw new Error("pane disconnected mid-paste");
          return { type: "ok" };
        }
        return undefined;
      },
    });

    await rig.session.prompt(textPrompt("t-partial", "start"));
    rig.setStatus("working");
    rig.transcript.append({ id: "u-partial", kind: "user", text: "start" });
    await rig.session.live.reconcile();

    await rig.session.prompt({
      clientMessageId: "steer-partial-img",
      delivery: "steer",
      input: {
        type: "message",
        content: [
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          { type: "image", data: TINY_PNG_B64, mimeType: "image/gif" },
        ],
      },
    });

    expect(pasteCalls).toBe(2);
    expect(promptResultsOf(rig.events, "steer-partial-img")[0]!.result).toEqual({
      type: "failed",
      error: {
        message: expect.stringMatching(/partially failed after 1 attachment/i),
        code: "delivery_uncertain",
      },
    });

    // Duplicate MUST NOT paste again.
    await rig.session.prompt({
      clientMessageId: "steer-partial-img",
      delivery: "steer",
      input: {
        type: "message",
        content: [
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          { type: "image", data: TINY_PNG_B64, mimeType: "image/gif" },
        ],
      },
    });
    expect(pasteCalls).toBe(2);
    expect(promptResultsOf(rig.events, "steer-partial-img")).toHaveLength(2);
  });

  it("reports written_not_submitted with an images-pasted message when freeze fires during the pure-image pre-Enter window", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-idemp-img-freeze-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => { releaseRead = r; });
    let readStarted!: () => void;
    const onReadStarted = new Promise<void>((r) => { readStarted = r; });

    const rig = await setupRig({
      imagePasteMode: "bracketed-line",
      onRequest: async (method) => {
        if (method === "pane.read") {
          readStarted();
          await readGate;
          return { type: "pane_read", read: { pane_id: "hc:t1", text: "ready >" } };
        }
        return undefined;
      },
    });

    const imagePrompt: ProviderPrompt = {
      clientMessageId: "img-freeze-pre-enter",
      delivery: "auto",
      input: {
        type: "message",
        content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
      },
    };

    const p1 = rig.session.prompt(imagePrompt);
    await onReadStarted;

    // Images have been pasted, Enter has NOT been sent yet; session freezes during pre-Enter verification.
    rig.session.freeze("Agent left", "The pane now runs zsh.");
    releaseRead();
    await p1;

    expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(rig.sentReqs.filter((r) => r.method === "pane.guarded_send_keys")).toHaveLength(0);
    expect(promptResultsOf(rig.events, "img-freeze-pre-enter")).toEqual([
      expect.objectContaining({
        clientMessageId: "img-freeze-pre-enter",
        result: {
          type: "failed",
          error: {
            message: "Images were pasted into the terminal, but Enter was not sent: The pane now runs zsh. Submit or clear them in the terminal.",
            code: "written_not_submitted",
          },
        },
      }),
    ]);

    // Duplicate after freeze hits cache with the same written_not_submitted failure and does not paste again.
    await rig.session.prompt(imagePrompt);
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(promptResultsOf(rig.events, "img-freeze-pre-enter")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "img-freeze-pre-enter")[1]!.result).toEqual(
      promptResultsOf(rig.events, "img-freeze-pre-enter")[0]!.result,
    );
  });

  it("codes and caches #83 guarded text written_not_submitted so duplicate clientMessageId is never resent", async () => {
    const emptyClaudeScreen = [
      "Claude Code v2.1",
      "",
      "────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────",
      "  ? for shortcuts",
    ].join("\n");
    const popupAfterPasteScreen = [
      "Claude Code v2.1",
      "",
      "────────────────────────────────────────────────",
      "❯ inspect src",
      "────────────────────────────────────────────────",
      "❯ src/index.ts",
      "  src/prompt.ts",
    ].join("\n");

    let screen = emptyClaudeScreen;
    const tuiDelivery = createTuiPromptSupport({
      harness: "claude",
      nativeKind: FAKE_HARNESS_ID,
      label: "Claude Code",
    });

    const rig = await setupRig({
      agentOverrides: {
        terminal_id: "tmux:%1",
        pane_id: "tmux:%1",
        workspace_id: "tmux:ws:$0",
        tab_id: "tmux:tab:@0",
      },
      promptSettleMs: 0,
      capabilities: () => ({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: true,
      }),
      submitPrompt: tuiDelivery.submitPrompt,
      onRequest: async (method) => {
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
        }
        if (method === "pane.send_text") {
          screen = popupAfterPasteScreen;
          return { type: "ok" };
        }
        return undefined;
      },
    });

    // First send: pre-send sees empty box, pastes text, post-paste sees completion popup -> written_not_submitted.
    await rig.session.prompt(textPrompt("tui-wns-1", "inspect src"));
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(rig.sentReqs.filter((r) => r.method === "pane.guarded_send_keys")).toHaveLength(0);
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(promptResultsOf(rig.events, "tui-wns-1")).toEqual([
      expect.objectContaining({
        clientMessageId: "tui-wns-1",
        result: {
          type: "failed",
          error: {
            message: expect.stringMatching(/sitting in the terminal input, unsent.*completion menu/i),
            code: "written_not_submitted",
          },
        },
      }),
    ]);

    // Duplicate with the same clientMessageId MUST be served from cache (never pasted a second time).
    screen = emptyClaudeScreen;
    await rig.session.prompt(textPrompt("tui-wns-1", "inspect src"));
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "tui-wns-1")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "tui-wns-1")[1]!.result).toEqual(
      promptResultsOf(rig.events, "tui-wns-1")[0]!.result,
    );
  });

  it("classifies freeze or throw during #83 checkPromptInput pre-check as uncached not_written for both auto and steer", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-idemp-precheck-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    // A. Auto: freeze during checkPromptInput -> not_written (never cached as delivery_uncertain).
    {
      let releaseCheck!: () => void;
      const checkGate = new Promise<void>((r) => { releaseCheck = r; });
      let checkStarted!: () => void;
      const onCheckStarted = new Promise<void>((r) => { checkStarted = r; });

      const rig = await setupRig({
        imagePasteMode: "bracketed-line",
        checkPromptInput: async () => {
          checkStarted();
          await checkGate;
          return null;
        },
      });

      const imgPrompt: ProviderPrompt = {
        clientMessageId: "precheck-freeze-auto",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
        },
      };

      const p1 = rig.session.prompt(imgPrompt);
      await onCheckStarted;
      expect(rig.session.state.tracker.isPending).toBe(false);
      rig.session.freeze("Agent left", "Pane exited during pre-check");
      releaseCheck();
      await p1;

      expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(0);
      expect(promptResultsOf(rig.events, "precheck-freeze-auto")).toEqual([
        expect.objectContaining({
          clientMessageId: "precheck-freeze-auto",
          result: {
            type: "failed",
            error: {
              message: "The conversation changed before delivery; input was not sent",
              code: "not_written",
            },
          },
        }),
      ]);
    }

    // B. Steer: freeze during checkPromptInput -> MUST emit not_written (not return silently and hang Paseo).
    {
      let releaseCheck!: () => void;
      const checkGate = new Promise<void>((r) => { releaseCheck = r; });
      let checkStarted!: () => void;
      const onCheckStarted = new Promise<void>((r) => { checkStarted = r; });

      const rig = await setupRig({
        imagePasteMode: "bracketed-line",
        checkPromptInput: async () => {
          checkStarted();
          await checkGate;
          return null;
        },
      });

      await rig.session.prompt(textPrompt("t-precheck-steer", "work"));
      rig.setStatus("working");
      rig.transcript.append({ id: "u-precheck-steer", kind: "user", text: "work" });
      await rig.session.live.reconcile();

      const steerImg: ProviderPrompt = {
        clientMessageId: "precheck-freeze-steer",
        delivery: "steer",
        input: {
          type: "message",
          content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
        },
      };

      const p1 = rig.session.prompt(steerImg);
      await onCheckStarted;
      rig.session.freeze("Agent left", "Pane exited during steer pre-check");
      releaseCheck();
      await p1;

      expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(0);
      expect(promptResultsOf(rig.events, "precheck-freeze-steer")).toEqual([
        expect.objectContaining({
          clientMessageId: "precheck-freeze-steer",
          result: {
            type: "failed",
            error: {
              message: "The conversation changed before delivery; input was not sent",
              code: "not_written",
            },
          },
        }),
      ]);
    }

    // C. Throw inside checkPromptInput (before deliveryStarted) -> not_written, uncached so retry succeeds.
    {
      let shouldThrow = true;
      const rig = await setupRig({
        imagePasteMode: "bracketed-line",
        checkPromptInput: async () => {
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error("screen read RPC failed");
          }
          return null;
        },
      });

      await rig.session.prompt(textPrompt("t-precheck-throw", "work"));
      rig.setStatus("working");
      rig.transcript.append({ id: "u-precheck-throw", kind: "user", text: "work" });
      await rig.session.live.reconcile();

      const steerImg: ProviderPrompt = {
        clientMessageId: "precheck-throw-steer",
        delivery: "steer",
        input: {
          type: "message",
          content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
        },
      };

      await rig.session.prompt(steerImg);
      expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(0);
      expect(promptResultsOf(rig.events, "precheck-throw-steer")[0]!.result).toEqual({
        type: "failed",
        error: { message: "screen read RPC failed", code: "not_written" },
      });

      // Retry with the same clientMessageId proceeds because not_written was not cached.
      await rig.session.prompt(steerImg);
      expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
      expect(promptResultsOf(rig.events, "precheck-throw-steer")[1]!.result.type).toBe("steer");
    }
  });

  it("handles steer branch freeze windows: pure-image pre-Enter written_not_submitted and in-flight submitPrompt delivery_uncertain vs not_written", async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-idemp-steer-branches-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    // A. Steer pure-image frozen during post-paste pre-Enter verification -> written_not_submitted & cached.
    {
      let releaseRead!: () => void;
      const readGate = new Promise<void>((r) => { releaseRead = r; });
      let readStarted!: () => void;
      const onReadStarted = new Promise<void>((r) => { readStarted = r; });

      const rig = await setupRig({
        imagePasteMode: "bracketed-line",
        onRequest: async (method) => {
          if (method === "pane.read") {
            readStarted();
            await readGate;
            return { type: "pane_read", read: { pane_id: "hc:t1", text: "ready >" } };
          }
          return undefined;
        },
      });

      await rig.session.prompt(textPrompt("t-steer-img-freeze", "work"));
      rig.setStatus("working");
      rig.transcript.append({ id: "u-steer-img-freeze", kind: "user", text: "work" });
      await rig.session.live.reconcile();

      const steerImg: ProviderPrompt = {
        clientMessageId: "steer-img-freeze",
        delivery: "steer",
        input: {
          type: "message",
          content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
        },
      };

      const p1 = rig.session.prompt(steerImg);
      await onReadStarted;
      rig.session.freeze("Agent left", "Pane changed during steer image pre-Enter");
      releaseRead();
      await p1;

      expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
      expect(rig.sentReqs.filter((r) => r.method === "pane.guarded_send_keys")).toHaveLength(0);
      expect(promptResultsOf(rig.events, "steer-img-freeze")).toEqual([
        expect.objectContaining({
          clientMessageId: "steer-img-freeze",
          result: {
            type: "failed",
            error: {
              message: expect.stringMatching(/Images were pasted into the terminal, but Enter was not sent/i),
              code: "written_not_submitted",
            },
          },
        }),
      ]);

      // Duplicate after freeze hits cache and never re-pastes.
      await rig.session.prompt(steerImg);
      expect(rig.sentReqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
      expect(promptResultsOf(rig.events, "steer-img-freeze")).toHaveLength(2);
    }

    // B. Steer frozen while submitPrompt is in flight -> accepted outcome reports delivery_uncertain & caches.
    {
      let releaseSteer!: () => void;
      const steerGate = new Promise<void>((r) => { releaseSteer = r; });
      let steerStarted!: () => void;
      const onSteerStarted = new Promise<void>((r) => { steerStarted = r; });

      const rig = await setupRig({
        submitPrompt: async (_target, _text, ctx) => {
          if (ctx.delivery === "steer") {
            steerStarted();
            await steerGate;
          }
          return { type: "accepted" };
        },
      });

      await rig.session.prompt(textPrompt("t-steer-inflight-freeze", "work"));
      rig.setStatus("working");
      rig.transcript.append({ id: "u-steer-inflight-freeze", kind: "user", text: "work" });
      await rig.session.live.reconcile();

      const p1 = rig.session.prompt(textPrompt("steer-freeze-acc", "adjust", "steer"));
      await onSteerStarted;
      rig.session.freeze("Agent left", "Pane died mid-steer");
      releaseSteer();
      await p1;

      expect(promptResultsOf(rig.events, "steer-freeze-acc")).toEqual([
        expect.objectContaining({
          clientMessageId: "steer-freeze-acc",
          result: {
            type: "failed",
            error: {
              message: "The conversation changed while steering was being delivered",
              code: "delivery_uncertain",
            },
          },
        }),
      ]);

      // Cached as delivery_uncertain across read-only state (NOT generic read-only not_written).
      await rig.session.prompt(textPrompt("steer-freeze-acc", "adjust", "steer"));
      expect(rig.submissions).toHaveLength(2);
      expect(promptResultsOf(rig.events, "steer-freeze-acc")[1]!.result).toEqual(
        promptResultsOf(rig.events, "steer-freeze-acc")[0]!.result,
      );
    }

    // C. Steer frozen while submitPrompt is in flight, but submitPrompt returned definite rejected -> not_written.
    {
      let releaseSteer!: () => void;
      const steerGate = new Promise<void>((r) => { releaseSteer = r; });
      let steerStarted!: () => void;
      const onSteerStarted = new Promise<void>((r) => { steerStarted = r; });

      const rig = await setupRig({
        submitPrompt: async (_target, _text, ctx) => {
          if (ctx.delivery === "steer") {
            steerStarted();
            await steerGate;
            return { type: "rejected", message: "Agent refused before writing" };
          }
          return { type: "accepted" };
        },
      });

      await rig.session.prompt(textPrompt("t-steer-inflight-rej", "work"));
      rig.setStatus("working");
      rig.transcript.append({ id: "u-steer-inflight-rej", kind: "user", text: "work" });
      await rig.session.live.reconcile();

      const p1 = rig.session.prompt(textPrompt("steer-freeze-rej", "adjust", "steer"));
      await onSteerStarted;
      rig.session.freeze("Agent left", "Pane died mid-steer");
      releaseSteer();
      await p1;

      expect(promptResultsOf(rig.events, "steer-freeze-rej")).toEqual([
        expect.objectContaining({
          clientMessageId: "steer-freeze-rej",
          result: {
            type: "failed",
            error: {
              message: "Agent refused before writing",
              code: "not_written",
            },
          },
        }),
      ]);
    }
  });
});

describe("prompt results for ended turns and escaped failures (#86)", () => {
  it("replays delivery_uncertain, not completed, for a duplicate whose turn failed or was canceled", async () => {
    // A. The turn failed: the chat froze while it ran.
    {
      const rig = await setupRig();
      await rig.session.prompt(textPrompt("ended-failed", "work"));
      expect(promptResultsOf(rig.events, "ended-failed")[0]!.result.type).toBe("turn");
      rig.session.freeze("Agent replaced", "The bound foreground agent changed.");
      expect(rig.events.some((e) => e.type === "session.turn" && e.state === "failed")).toBe(true);

      await rig.session.prompt(textPrompt("ended-failed", "work"));
      expect(rig.submissions).toHaveLength(1);
      expect(promptResultsOf(rig.events, "ended-failed")[1]!.result).toEqual({
        type: "failed",
        error: {
          message: "This message was already handled and its turn failed: The bound foreground agent changed. It was not sent again.",
          code: "delivery_uncertain",
        },
      });
    }

    // B. The turn was canceled: Stop on an unconfirmed delivery while the agent is idle.
    {
      const rig = await setupRig({ submitPrompt: async () => ({ type: "uncertain", message: "socket timed out" }) });
      await rig.session.prompt(textPrompt("ended-canceled", "maybe"));
      expect(rig.session.state.tracker.isUncertain).toBe(true);
      await rig.session.interrupt("req-stop");
      expect(rig.events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);

      await rig.session.prompt(textPrompt("ended-canceled", "maybe"));
      expect(rig.submissions).toHaveLength(1);
      expect(promptResultsOf(rig.events, "ended-canceled")[1]!.result).toEqual({
        type: "failed",
        error: {
          message: expect.stringMatching(/^This message was already handled and its turn was canceled: Stopped\..*It was not sent again\.$/),
          code: "delivery_uncertain",
        },
      });
    }
  });

  it("replays the uncertain turn's failure to a duplicate once that turn settles as failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const rig = await setupRig({
      submitPrompt: async () => ({ type: "uncertain", message: "stalled" }),
    });
    await rig.session.prompt(textPrompt("unc-dup", "maybe arrived"));
    await rig.session.live.reconcile();
    vi.setSystemTime(Date.now() + 16_000);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    await rig.session.prompt(textPrompt("unc-dup", "maybe arrived"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "unc-dup")[1]!.result).toEqual({
      type: "failed",
      error: { message: expect.stringMatching(/its turn failed: .*could not confirm the prompt/i), code: "delivery_uncertain" },
    });
  });

  it("settles a pre-write throw that escapes admission through the controller, so a waiting duplicate gets it", async () => {
    const rig = await setupRig();
    const malformed: ProviderPrompt = {
      clientMessageId: "escaped-pre",
      delivery: "auto",
      input: { type: "message", content: null as never },
    };
    const p1 = rig.session.prompt(malformed);
    const p2 = rig.session.prompt(malformed);
    await Promise.all([p1, p2]);

    expect(rig.submissions).toHaveLength(0);
    const results = promptResultsOf(rig.events, "escaped-pre");
    expect(results).toHaveLength(2);
    for (const ev of results) {
      expect(ev.result).toMatchObject({ type: "failed", error: { code: "not_written" } });
    }
    expect(results[1]!.result).toEqual(results[0]!.result);

    // Nothing was written, so the failure is not cached: a corrected retry with the same id is delivered.
    await rig.session.prompt(textPrompt("escaped-pre", "fixed"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "escaped-pre")[2]!.result.type).toBe("turn");
  });

  it("settles a post-write throw that escapes admission as delivery_uncertain for the waiter and later duplicates", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const rig = await setupRig({
      submitPrompt: async () => {
        await gate;
        return { type: "accepted" };
      },
    });
    const tracker = rig.session.state.tracker;
    const accept = vi.spyOn(tracker, "acceptPending").mockImplementation(() => { throw new Error("tracker exploded"); });
    const uncertain = vi.spyOn(tracker, "pendingUncertain").mockImplementation(() => { throw new Error("tracker exploded again"); });
    try {
      const p1 = rig.session.prompt(textPrompt("escaped-post", "hello"));
      const p2 = rig.session.prompt(textPrompt("escaped-post", "hello"));
      await new Promise((r) => setTimeout(r, 10));
      release();
      await Promise.all([p1, p2]);
    } finally {
      accept.mockRestore();
      uncertain.mockRestore();
    }

    expect(rig.submissions).toHaveLength(1);
    const results = promptResultsOf(rig.events, "escaped-post");
    expect(results).toHaveLength(2);
    for (const ev of results) {
      expect(ev.result).toEqual({ type: "failed", error: { message: "tracker exploded again", code: "delivery_uncertain" } });
    }

    // Cached: a later duplicate replays it and is never resent.
    await rig.session.prompt(textPrompt("escaped-post", "hello"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "escaped-post")[2]!.result).toEqual(results[0]!.result);
  });

  it("routes a session.prompt dispatch failure through the session instead of claiming not_written", async () => {
    const agent = makeAgent();
    const transcript = new FakeTranscript();
    transcript.set([{ id: "u0", kind: "user", text: "init" }]);
    const adapter = makeFakeAdapter(transcript);
    const sent: string[] = [];
    const provider = createMuxProvider(adapter, async () => "test-scope-86", {
      createClient: async () => ({
        request: mockBackendRequest(async (method) => {
          sent.push(method);
          if (method === "agent.list") return { type: "agent_list", agents: [agent] };
          if (method === "pane.list") return { type: "pane_list", panes: [] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: agent.pane_id,
                foreground_process_group_id: 100,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 100, name: "fake" }],
              },
            };
          }
          return { type: "ok" };
        }),
        ping: async () => ({ type: "pong", version: "1.0.0", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      }),
    });
    const conn = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    const promptSpy = vi.spyOn(MuxHarnessSession.prototype, "prompt");
    try {
      await conn.send({
        type: "session.open",
        requestId: "req-open-86",
        sessionId: "sess-86",
        config: { ...baseConfig, providerOptions: { [MUX_BIND_OPTION]: { terminalId: agent.terminal_id } } },
        history: "skip",
      });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.opened" && e.sessionId === "sess-86")).toBe(true));

      promptSpy.mockRejectedValueOnce(new Error("dispatch exploded"));
      await conn.send({ type: "session.prompt", sessionId: "sess-86", prompt: textPrompt("pv-1", "hello") });
      await vi.waitFor(() => expect(promptResultsOf(events, "pv-1")).toHaveLength(1));
      expect(promptResultsOf(events, "pv-1")[0]!.result).toEqual({
        type: "failed",
        error: { message: "dispatch exploded", code: "delivery_uncertain" },
      });

      // The session recorded it: a retry of the same id is answered from the record and never reaches the pane.
      await conn.send({ type: "session.prompt", sessionId: "sess-86", prompt: textPrompt("pv-1", "hello") });
      await vi.waitFor(() => expect(promptResultsOf(events, "pv-1")).toHaveLength(2));
      expect(promptResultsOf(events, "pv-1")[1]!.result).toEqual(promptResultsOf(events, "pv-1")[0]!.result);
      expect(sent).not.toContain("agent.prompt");
    } finally {
      promptSpy.mockRestore();
      await conn.close();
    }
  });

  it("deduplicates same clientMessageId after uncertain first image paste (auto and steer) with zero new writes, while keeping definite not_written retryable", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-idemp-first-paste-"));
    tempDirs.push(stateDir);
    process.env.XDG_STATE_HOME = stateDir;

    let pasteCalls = 0;
    let pasteError: unknown = new BackendError("hc_timeout", "framed paste timed out");
    const rig = await setupRig({
      imagePasteMode: "bracketed-each",
      onRequest: async (method) => {
        if (method === "pane.send_text") {
          pasteCalls += 1;
          if (pasteError !== null) throw pasteError;
          return { type: "ok" };
        }
        return undefined;
      },
    });

    const imagePrompt = (id: string, delivery: "auto" | "steer"): ProviderPrompt => ({
      clientMessageId: id,
      delivery,
      input: {
        type: "message",
        content: [
          { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
          { type: "text", text: "inspect screenshot" },
        ],
      },
    });

    // 1. Auto: uncertain first image paste settles as `delivery_uncertain`; retrying same clientMessageId writes nothing.
    await rig.session.prompt(imagePrompt("auto-img-uncertain", "auto"));
    expect(pasteCalls).toBe(1);
    expect(rig.submissions).toEqual([]);
    await rig.session.live.reconcile();
    vi.setSystemTime(Date.now() + 20_000);
    await rig.session.live.reconcile();
    expect(rig.events).toContainEqual(
      expect.objectContaining({
        type: "session.turn",
        state: "failed",
        error: expect.objectContaining({ code: "delivery_uncertain" }),
      }),
    );

    await rig.session.prompt(imagePrompt("auto-img-uncertain", "auto"));
    expect(pasteCalls).toBe(1);
    expect(rig.submissions).toEqual([]);
    expect(promptResultsOf(rig.events, "auto-img-uncertain")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "auto-img-uncertain")[1]!.result).toEqual({
      type: "failed",
      error: {
        message: expect.stringMatching(/already handled.*not sent again/i),
        code: "delivery_uncertain",
      },
    });

    // 2. Definite pre-write `not_written` on first image paste (`agent_not_ready`, e.g. copy-mode) stays retryable.
    pasteError = new BackendError("agent_not_ready", "tmux pane is in copy-mode");
    await rig.session.prompt(imagePrompt("auto-img-retryable", "auto"));
    expect(pasteCalls).toBe(2);
    expect(rig.submissions).toEqual([]);
    expect(promptResultsOf(rig.events, "auto-img-retryable")[0]!.result).toEqual({
      type: "failed",
      error: { message: "tmux pane is in copy-mode", code: "not_written" },
    });

    pasteError = null;
    await rig.session.prompt(imagePrompt("auto-img-retryable", "auto"));
    expect(pasteCalls).toBe(3);
    expect(rig.submissions.map((s) => s.text)).toEqual(["inspect screenshot"]);
    expect(promptResultsOf(rig.events, "auto-img-retryable")[1]!.result).toEqual({
      type: "turn",
      turnId: expect.any(String),
    });

    // 3. Steer: uncertain first image paste caches `delivery_uncertain` so duplicate produces zero new writes.
    rig.setStatus("working");
    rig.transcript.append({ id: "u-retryable", kind: "user", text: "inspect screenshot" });
    await rig.session.live.reconcile();
    rig.submissions.length = 0;

    pasteError = new Error("transport disconnected mid-paste");
    await rig.session.prompt(imagePrompt("steer-img-uncertain", "steer"));
    expect(pasteCalls).toBe(4);
    expect(rig.submissions).toEqual([]);
    expect(promptResultsOf(rig.events, "steer-img-uncertain")[0]!.result).toEqual({
      type: "failed",
      error: {
        message: expect.stringMatching(/Steer delivery could not be confirmed: Image paste could not be confirmed:/),
        code: "delivery_uncertain",
      },
    });

    await rig.session.prompt(imagePrompt("steer-img-uncertain", "steer"));
    expect(pasteCalls).toBe(4);
    expect(rig.submissions).toEqual([]);
    expect(promptResultsOf(rig.events, "steer-img-uncertain")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "steer-img-uncertain")[1]!.result).toEqual(
      promptResultsOf(rig.events, "steer-img-uncertain")[0]!.result,
    );
  });
});
