import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { bindingOf } from "../server/binding.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { processInstanceId } from "../server/backend/process-instance.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { foldQueueOperation, showsClaudeSendNowHint } from "../server/harness/claude/queued-input.js";
import { createClaudeSendNowSupport, SEND_NOW_KEYS } from "../server/harness/claude/send-queued-now.js";
import { createClaudeTranscriptState, foldClaudeTranscriptLinesIncremental } from "../server/harness/claude/transcript.js";
import type { QueuedInputCounters, QueueSendContext, QueueSendResult } from "../server/harness/queue-types.js";
import type { HarnessAdapter, TranscriptSnapshot } from "../server/harness/types.js";
import { PendingSteerStore } from "../server/pending-steers.js";
import { CHAT_ACCESS_REFUSAL } from "../server/rpc-support.js";
import { registerSteersSendNowRpc } from "../server/send-now.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { callerPaseo, outsideScope } from "./fake-chat-access.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

// Layout as captured from Claude Code 2.1.353 (tmux, 100 columns) with two queued messages.
const RULE = "─".repeat(60);
const HINT = "  ⎿  Queued · ctrl+x ctrl+s to send now";
/** `tmux capture-pane -e` of the box while messages are queued (2.1.353): a greyed `❯`, then the drawn cursor. */
const QUEUED_BOX = "\x1b[38;5;248m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit queued messages\x1b[0m";
function screen(options: { hint?: string; box?: string; spinner?: string; above?: string[] } = {}): string {
  return [
    "❯ hold: a",
    "",
    "● partial",
    "",
    ...(options.above ?? ["❯ msg one", "", "❯ msg two"]),
    options.hint ?? HINT,
    "",
    options.spinner ?? "✻ Vibing… (7s · ↓ 2 tokens)",
    "  tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf",
    RULE,
    options.box ?? QUEUED_BOX,
    RULE,
    "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt",
  ].join("\n");
}
const plain = (options?: Parameters<typeof screen>[0]) => stripAnsi(screen(options));

describe("send-now hint and guard hash", () => {
  it("accepts only the default hints in their place above an idle box", () => {
    expect(showsClaudeSendNowHint(plain())).toBe(true);
    expect(showsClaudeSendNowHint(plain({ hint: "  ⎿  Queued · ctrl+enter to send now" }))).toBe(true);
    expect(showsClaudeSendNowHint(plain({ box: "❯ " }))).toBe(true);
    expect(showsClaudeSendNowHint(plain({ spinner: "● Synthesizing… (10s · ↓ 2 tokens)" }))).toBe(true); // reduced motion
    for (const refused of [
      plain({ hint: "  ⎿  Queued · ctrl+k to send now" }),
      plain({ hint: "  ctrl+x ctrl+s to send now" }), // wrapped on a narrow terminal
      plain({ hint: "" }),
      plain({ box: "❯ half written" }),
      // The same words quoted by a tool result or a reply.
      plain({ above: ["● Bash(cat notes)"] }),
      plain({ above: ["❯ msg one", "", "● the screen says"] }),
      plain({ spinner: "● Read(file)" }),
    ]) {
      expect(showsClaudeSendNowHint(refused), refused).toBe(false);
    }
  });

  it("ignores the spinner and streamed text, but not the box, the hint or a dialog", () => {
    const hash = (text: string) => hashGuardedScreen(text, "composer");
    const base = hash(plain());
    expect(hash(plain({ spinner: "· Vibing… (9s · ↓ 40 tokens)" }))).toBe(base);
    expect(hash(plain().replace("● partial", "● partial reply, still streaming\n  more"))).toBe(base);
    expect(hash(plain({ box: "❯ draft" }))).not.toBe(base);
    expect(hash(plain({ hint: "" }))).not.toBe(base);
    expect(hash(`${RULE}\n Do you want to proceed?\n ❯ 1. Yes`)).not.toBe(base);
    expect(hash("no box\n✻ one")).not.toBe(hash("no box\n· two"));
  });
});

describe("queue records", () => {
  it("counts them from the transcript", () => {
    const state = createClaudeTranscriptState();
    const line = (operation: string, reason?: string) => JSON.stringify({ type: "queue-operation", operation, reason });
    foldClaudeTranscriptLinesIncremental(state, [line("enqueue"), line("enqueue"), line("enqueue")], 0);
    foldClaudeTranscriptLinesIncremental(state, [line("dequeue"), line("remove", "absorbed_mid_turn")], 3);
    expect(state.queuedInput).toEqual({ pending: 1, dequeued: 1, absorbed: 1, withdrawn: 0 });
    expect(foldQueueOperation(state.queuedInput, { operation: "popAll" })).toMatchObject({ pending: 0, withdrawn: 1 });
  });
});

interface Rig {
  status: AgentInfo["agent_status"];
  frame: string;
  queue: QueuedInputCounters | null;
  processPid: number;
  command: string;
  /** What the guarded write does: the queue it leaves, and its reply. */
  write: (rig: Rig) => unknown;
  /**
   * herdr-core: `pane.read` carries no styling, and this answers one `pane.observe_styled` look (`null`: it missed).
   * Unset: `pane.read` keeps styling (tmux, Rex).
   */
  observe?: (rig: Rig, look: number, signal: AbortSignal | undefined) => string | null | Promise<string | null>;
  blocked: () => string | null;
  recheckMs: number;
}

async function attempt(overrides: Partial<Rig> = {}, instanceId?: string) {
  const sent: Record<string, unknown>[] = [];
  let written = false;
  let looks = 0;
  const rig: Rig = {
    status: "working",
    frame: screen(),
    queue: { pending: 2, dequeued: 0, absorbed: 0, withdrawn: 0 },
    processPid: process.pid,
    command: "claude",
    write: (state) => {
      state.queue = { pending: 0, dequeued: 2, absorbed: 0, withdrawn: 0 };
      return { type: "ok", mode: "best-effort" };
    },
    blocked: () => null,
    recheckMs: 2_000,
    ...overrides,
  };
  const support = createClaudeSendNowSupport({
    isOccupant: (info) => info.foreground_processes.some((proc) => proc.name === "claude"),
    detectPanelMarker: () => false,
    confirmMs: 40,
    pollMs: 5,
    recheckMs: rig.recheckMs,
  });
  const result = await support.sendQueuedNow({
    paneId: "w1:p1",
    terminalId: "term_1",
    target: { pid: process.pid, instanceId: instanceId ?? (await processInstanceId(process.pid)) },
    capabilities: (rig.observe ? { ansiScreenRead: false, styledObservation: true } : undefined) as BackendCapabilities | undefined,
    request: mockBackendRequest(async (method, params, requestOptions) => {
      if (method === "pane.observe_styled") {
        return { type: "pane_styled_screen", screen: await rig.observe!(rig, ++looks, requestOptions?.signal) };
      }
      if (method === "agent.get") {
        return { agent: agentInfo(rig.status) };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: { pane_id: "w1:p1", foreground_process_group_id: rig.processPid, foreground_processes: [{ pid: rig.processPid, name: rig.command }] },
        };
      }
      if (method === "pane.read") {
        const text = params?.strip_ansi || rig.observe ? stripAnsi(rig.frame) : rig.frame;
        return { type: "pane_read", read: { pane_id: "w1:p1", text, source: "visible", truncated: false, revision: 1 } };
      }
      if (method === "pane.guarded_send_keys") {
        sent.push(params!);
        return rig.write(rig);
      }
      throw new Error(`unexpected ${method}`);
    }),
    readTranscript: async () => ({ ...(rig.queue ? { queuedInput: rig.queue } : {}) }) as TranscriptSnapshot,
    blocked: () => rig.blocked(),
    onWritten: () => { written = true; },
    signal: new AbortController().signal,
  });
  return { result, sent, written, looks };
}

function agentInfo(status: AgentInfo["agent_status"]) {
  return {
    terminal_id: "term_1", pane_id: "w1:p1", agent: "claude", name: null, cwd: "/w", foreground_cwd: "/w", title: null,
    terminal_title: null, terminal_title_stripped: null, display_agent: null, agent_status: status,
    screen_detection_skipped: false, state_labels: {}, tokens: {}, agent_session: null, workspace_id: "w1",
    tab_id: "w1:t1", focused: true, launch_pending: false, interactive_ready: true, state_change_seq: 1,
    completion_seq: 0, revision: 1,
  };
}

describe("Claude Code send now", () => {
  it("sends the chord once, guarded by pid and the composer, and waits for the queue records", async () => {
    const { result, sent, written } = await attempt();
    expect(result).toEqual({ type: "sent" });
    expect(written).toBe(true);
    expect(sent).toEqual([expect.objectContaining({
      keys: SEND_NOW_KEYS,
      expected_pid: process.pid,
      screen_hash_mode: "composer",
      expected_screen_hash: hashGuardedScreen(plain(), "composer"),
    })]);
  });

  it.each<[string, Partial<Rig>, string?]>([
    ["the agent is idle", { status: "idle" }],
    ["the agent waits for an approval", { status: "blocked" }],
    ["another process is in the foreground", { processPid: process.pid + 1 }],
    ["the process was replaced", {}, "1:1"],
    ["the foreground is not Claude Code", { command: "vim" }],
    ["the transcript records no queue", { queue: null }],
    ["the queue already drained", { queue: { pending: 0, dequeued: 2, absorbed: 0, withdrawn: 0 } }],
    ["a draft is in the box", { frame: screen({ box: "❯ unsent \x1b[2mx\x1b[0m" }) }],
    ["a draft reads like the placeholder", { frame: screen({ box: "❯ Press up to edit queued messages" }) + "\x1b[2m \x1b[0m" }],
    ["the hint is missing", { frame: screen({ hint: "" }) }],
    ["a dialog is open", { frame: `${RULE}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel` }],
  ])("writes nothing when %s", async (_name, overrides, instanceId) => {
    const { result, sent } = await attempt(overrides, instanceId);
    expect(result.type).toBe("refused");
    expect(sent).toEqual([]);
  });

  it("reports a guard rejection as refused and never retries", async () => {
    const { result, sent } = await attempt({ write: () => ({ type: "rejected", mode: "best-effort", code: "screen_changed", message: "changed" }) });
    expect(result.type).toBe("refused");
    expect(sent).toHaveLength(1);
  });

  const ok = { type: "ok", mode: "best-effort" };
  const leaving = (queue: QueuedInputCounters) => (rig: Rig) => {
    rig.queue = queue;
    return ok;
  };

  it("counts a queue the running turn took in by itself", async () => {
    const { result } = await attempt({ write: leaving({ pending: 0, dequeued: 0, absorbed: 2, withdrawn: 0 }) });
    expect(result.type).toBe("sent");
  });

  it.each<[string, Rig["write"]]>([
    ["nothing is recorded", () => ok],
    ["the write fails", () => { throw new Error("socket closed"); }],
    ["the queue was recalled instead", leaving({ pending: 0, dequeued: 0, absorbed: 0, withdrawn: 1 })],
  ])("is uncertain, with no retry, when %s", async (_name, write) => {
    const { result, sent } = await attempt({ write });
    expect(result.type).toBe("uncertain");
    expect(sent).toHaveLength(1);
  });
});

describe("Claude Code send now when one styled look misses (herdr-core)", () => {
  const noBox = "✻ Vibing… (7s · ↓ 2 tokens)";
  const coloured = (box: string) => screen({ box }).replaceAll(RULE, `\x1b[38;5;244m${RULE}\x1b[0m`);

  it.each<[string, () => string | null]>([
    ["fails", () => null],
    ["throws", () => { throw new Error("attach refused"); }],
    ["catches a half-drawn screen", () => noBox],
  ])("looks again when it %s, and writes once, guarded by the passing read", async (_name, miss) => {
    // The hint's chord changes between the looks, so the two reads hash differently.
    const later = screen({ hint: "  ⎿  Queued · ctrl+enter to send now" });
    const { result, sent, looks } = await attempt({
      observe: (rig, look) => {
        if (look > 1) return rig.frame;
        rig.frame = later;
        return miss();
      },
    });
    expect(result).toEqual({ type: "sent" });
    expect(looks).toBe(2);
    expect(sent).toEqual([expect.objectContaining({
      keys: SEND_NOW_KEYS,
      expected_pid: process.pid,
      expected_screen_hash: hashGuardedScreen(stripAnsi(later), "composer"),
    })]);
  });

  it("refuses with no key, within the bound, when no look ever succeeds", async () => {
    const started = Date.now();
    const { result, sent, looks } = await attempt({ observe: () => null, recheckMs: 150 });
    expect(result).toEqual({ type: "refused", reason: "The terminal does not show an empty input box." });
    expect(sent).toEqual([]);
    expect(looks).toBeGreaterThan(2);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("cuts short a look that would outlast the bound", async () => {
    const { result, sent, looks } = await attempt({
      recheckMs: 100,
      observe: (_rig, look, signal) =>
        look === 1 ? null : new Promise((resolve) => signal!.addEventListener("abort", () => resolve(null))),
    });
    expect(result).toEqual({ type: "refused", reason: "The terminal does not show an empty input box." });
    expect(sent).toEqual([]);
    expect(looks).toBe(2);
  });

  it.each<[string, string]>([
    ["typed text in a coloured frame", coloured("❯ unsent draft")],
    ["text that is not dim, in a frame without colour", screen({ box: "❯ unsent draft" })],
  ])("refuses at once over %s", async (_name, frame) => {
    const { result, sent, looks } = await attempt({ frame, observe: (rig) => rig.frame });
    expect(result.type).toBe("refused");
    expect(sent).toEqual([]);
    expect(looks).toBe(1);
  });

  it.each<[string, (rig: Rig) => void, string]>([
    ["the turn ends", (rig) => { rig.status = "idle"; }, "not working"],
    ["an approval is waiting", (rig) => { rig.status = "blocked"; }, "not working"],
    ["a dialog appears", (rig) => { rig.frame = `${screen()}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel`; }, ""],
    ["the process changes", (rig) => { rig.processPid = process.pid + 1; }, ""],
    ["the foreground is another program", (rig) => { rig.command = "vim"; }, "foreground process"],
    ["the queue drains", (rig) => { rig.queue = { pending: 0, dequeued: 2, absorbed: 0, withdrawn: 0 }; }, "no queued message"],
    ["the hint goes", (rig) => { rig.frame = screen({ hint: "" }); }, "does not offer"],
    ["a draft appears", (rig) => { rig.frame = coloured("❯ unsent draft"); }, "empty input box"],
    ["the chat is stopped", (rig) => { rig.blocked = () => "A Stop is in progress."; }, "Stop"],
  ])("writes nothing when %s between the looks", async (_name, change, reason) => {
    const { result, sent } = await attempt({
      recheckMs: 150,
      observe: (rig, look) => {
        if (look > 1) return rig.frame;
        change(rig);
        return null;
      },
    });
    expect(result).toMatchObject({ type: "refused", reason: expect.stringContaining(reason) });
    expect(sent).toEqual([]);
  });

  it("stops looking as soon as the chat is stopped", async () => {
    let stopped = false;
    const { result, looks } = await attempt({
      blocked: () => (stopped ? "A Stop is in progress." : null),
      observe: () => {
        stopped = true;
        return null;
      },
    });
    expect(result).toEqual({ type: "refused", reason: "A Stop is in progress." });
    expect(looks).toBe(1);
  });

  it("asks the chat again right before the write, also when the first look passes", async () => {
    const { result, sent } = await attempt({ blocked: () => "A question or approval is waiting." });
    expect(result).toEqual({ type: "refused", reason: "A question or approval is waiting." });
    expect(sent).toEqual([]);
  });
});

/** A chat mid-turn with one queued message; `finish` settles the adapter's pending send-now. */
async function queuedChat() {
  const paneId = "hc:t1";
  const transcript = new FakeTranscript();
  transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
  let status: AgentInfo["agent_status"] = "idle";
  const agent = (): AgentInfo => ({
    ...agentInfo(status), terminal_id: paneId, pane_id: paneId, agent: FAKE_HARNESS_ID,
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
  });
  const calls: QueueSendContext[] = [];
  let finish!: (result: QueueSendResult) => void;
  const interrupts: string[] = [];
  const base = makeFakeAdapter(transcript);
  const adapter: HarnessAdapter = {
    ...base,
    supportsSteer: true,
    submitPrompt: async () => ({ type: "accepted" }),
    sendQueuedNow: (ctx) => {
      calls.push(ctx);
      return new Promise((resolve) => { finish = resolve; });
    },
  };
  const events: ProviderEvent[] = [];
  const store = new PendingSteerStore();
  const session = new MuxHarnessSession("s-send-now", bindingOf(agent(), adapter), {
    adapter,
    pendingSteers: store,
    capabilities: () => ({ guardedWrite: "best-effort", processIdentity: { remote: false } }) as BackendCapabilities,
    listAgents: async () => [agent()],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.send_keys") interrupts.push(method);
      if (method === "agent.get") return { agent: agent() };
      return method === "pane.process_info"
        ? { type: "pane_process_info", process_info: { pane_id: paneId, foreground_process_group_id: 77, foreground_processes: [{ pid: 77, name: "fake" }] } }
        : {};
    }),
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (event) => events.push(event),
  });
  await session.open({ cwd: "/w", env: { PASEO_AGENT_ID: "agent-1" }, mcpServers: {}, settings: {}, persist: true }, "skip");
  const prompt = (clientMessageId: string, delivery: "auto" | "steer") =>
    session.prompt({ clientMessageId, delivery, input: { type: "message", content: [{ type: "text", text: clientMessageId }] } });
  await prompt("task", "auto");
  status = "working";
  transcript.append({ id: "u1", kind: "user", text: "task" });
  await session.live.reconcile();
  await prompt("queued", "steer");
  // Without this, every refusal below would pass for the wrong reason.
  expect(session.state.pendingSteers).toHaveLength(1);
  const failed = (id: string) =>
    events.some((event) => event.type === "session.prompt_result" && event.clientMessageId === id && event.result.type === "failed");
  const setStatus = (next: AgentInfo["agent_status"]) => { status = next; };
  return { session, store, calls, interrupts, prompt, failed, setStatus, finish: (result: QueueSendResult) => finish(result) };
}

describe("send now against everything else that types", () => {
  it("offers the action for a local pane with guarded writes, not for a remote one", async () => {
    const chat = await queuedChat();
    try {
      expect(chat.store.get("agent-1").canSendNow).toBe(true);
      chat.session.state.paneId = "hc:box/t1";
      chat.session.publishPendingSteers();
      expect(chat.store.get("agent-1").canSendNow).toBeUndefined();
      expect((await chat.session.sendQueuedNow()).result).toBe("refused");
      expect(chat.calls).toEqual([]);
    } finally {
      chat.session.close();
    }
  });

  it("refuses a second send and a message, and holds Stop back, until the keys are written", async () => {
    const chat = await queuedChat();
    try {
      const sending = chat.session.sendQueuedNow();
      await vi.waitFor(() => expect(chat.calls).toHaveLength(1));
      expect((await chat.session.sendQueuedNow()).result).toBe("refused");
      await chat.prompt("meanwhile", "steer");
      expect(chat.failed("meanwhile")).toBe(true);
      const stopping = chat.session.interrupt("stop-1");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(chat.interrupts).toEqual([]);
      chat.calls[0]!.onWritten();
      await stopping;
      expect(chat.interrupts).toHaveLength(1);
      await chat.prompt("after", "steer");
      expect(chat.failed("after")).toBe(false);
      chat.finish({ type: "sent" });
      expect(await sending).toEqual({ result: "sent" });
    } finally {
      chat.session.close();
    }
  });

  it.each<[string, (chat: Awaited<ReturnType<typeof queuedChat>>) => unknown]>([
    ["a Stop arrives", (chat) => chat.session.interrupt("stop-1")],
    ["a card opens", (chat) => { chat.session.approvals.hasOpenCards = () => true; }],
    ["a panel opens", (chat) => { chat.session.state.terminalOverlay = "open"; }],
    ["the queue drains", (chat) => { chat.session.state.pendingSteers = []; }],
    ["the terminal session is replaced", (chat) => { chat.session.state.generation++; }],
  ])("tells the adapter, before it writes, that %s", async (_name, change) => {
    const chat = await queuedChat();
    try {
      const sending = chat.session.sendQueuedNow();
      await vi.waitFor(() => expect(chat.calls).toHaveLength(1));
      // Its own hold on messages is not a reason to stop.
      expect(chat.calls[0]!.blocked()).toBeNull();
      const changed = change(chat);
      expect(chat.calls[0]!.blocked()).toEqual(expect.any(String));
      chat.finish({ type: "refused", reason: "no" });
      await sending;
      await changed;
      expect(chat.session.state.admitting).toBe(false);
    } finally {
      chat.session.close();
    }
  });

  it("refuses a second send while the first still waits for confirmation", async () => {
    const chat = await queuedChat();
    try {
      const sending = chat.session.sendQueuedNow();
      await vi.waitFor(() => expect(chat.calls).toHaveLength(1));
      chat.calls[0]!.onWritten();
      expect((await chat.session.sendQueuedNow()).result).toBe("refused");
      expect(chat.calls).toHaveLength(1);
      chat.finish({ type: "sent" });
      await sending;
    } finally {
      chat.session.close();
    }
  });

  it.each<[string, (chat: Awaited<ReturnType<typeof queuedChat>>) => void]>([
    ["a delivery is in flight", (chat) => { chat.session.state.admitting = true; }],
    ["a mode or model switch is running", (chat) => { chat.session.state.configuring = true; }],
    ["a session reset is running", (chat) => { chat.session.state.switchingSession = true; }],
    ["an approval is open or being handed over", (chat) => { chat.session.approvals.hasOpenCards = () => true; }],
    ["a panel is open", (chat) => { chat.session.state.terminalOverlay = "open"; }],
    ["a Stop was requested", (chat) => { chat.session.state.tracker.interruptRequested(); }],
    ["the queue drained", (chat) => { chat.session.state.pendingSteers = []; }],
  ])("does not reach the terminal when %s", async (_name, arrange) => {
    const chat = await queuedChat();
    try {
      arrange(chat);
      expect((await chat.session.sendQueuedNow()).result).toBe("refused");
      expect(chat.calls).toEqual([]);
    } finally {
      chat.session.close();
    }
  });
});

describe("mux.steers.send-now asks with the caller's rights", () => {
  async function rig() {
    const chat = await queuedChat();
    let handler!: (input: { agentId: string }, context: unknown) => Promise<unknown>;
    registerSteersSendNowRpc(
      { handle: ((_contract: unknown, fn: never) => { handler = fn; }) as never },
      { byAgentId: () => [chat.session] },
      () => false,
    );
    const press = (read?: Parameters<typeof callerPaseo>[0]) => handler({ agentId: "agent-1" }, callerPaseo(read));
    return { chat, press };
  }
  const refusal = { result: "refused", reason: CHAT_ACCESS_REFUSAL };

  it.each<[string, (id: string) => unknown]>([
    ["the chat is outside the account's projects", outsideScope],
    ["there is no such chat", () => null],
    ["Paseo cannot be asked", () => { throw new Error("Transport not connected"); }],
  ])("sends no key when %s", async (_name, read) => {
    const { chat, press } = await rig();
    try {
      // `calls` counts the adapter's key writes; this one would stay pending if it were reached.
      expect(await Promise.race([press(read), vi.waitFor(() => expect(chat.calls).toHaveLength(1))])).toEqual(refusal);
      expect(chat.calls).toEqual([]);
      expect(chat.session.state.admitting).toBe(false);
    } finally {
      chat.session.close();
    }
  });

  it("holds nothing while asking, gives up on a check that never answers, and sends for a caller with access", async () => {
    const { chat, press } = await rig();
    try {
      vi.useFakeTimers();
      const stuck = press(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(0);
      expect(chat.session.state.admitting).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await stuck).toEqual(refusal);
      expect(chat.calls).toEqual([]);
      vi.useRealTimers();

      const sending = press();
      await vi.waitFor(() => expect(chat.calls).toHaveLength(1));
      chat.finish({ type: "sent" });
      expect(await sending).toEqual({ result: "sent" });
    } finally {
      vi.useRealTimers();
      chat.session.close();
    }
  });
});
