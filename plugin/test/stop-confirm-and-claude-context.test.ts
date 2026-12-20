import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { ModelCache } from "../server/config.js";
import { createClaudeIncrementalParser, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { claudeContextWindowMax } from "../server/harness/claude/model-window.js";
import type { HarnessAdapter, TranscriptUsage } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: "fake",
    name: "demo",
    agent_status: "idle",
    agent_session: { source: "tmux:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

describe("Stop confirmation on backends without nativeInterrupt (#247)", () => {
  async function setupNonNativeSession(opts: {
    nativeInterrupt?: boolean;
    interruptKeys?: readonly string[];
    adapterInterrupt?: HarnessAdapter["interrupt"];
    onPaneInterrupt?: () => unknown;
    getProcessInfo?: () => PaneProcessInfo | unknown;
    interruptConfirmMs?: number;
    interruptPollMs?: number;
    now?: () => number;
  } = {}) {
    const store = new FakeTranscript();
    store.set([
      { id: "old-user", kind: "user", text: "old" },
      { id: "old-end", kind: "assistant", text: "old answer" },
    ]);
    const adapter = makeFakeAdapter(store, { turnEvidence: "transcript" });
    Object.assign(adapter, { interruptKeys: opts.interruptKeys ?? ["esc"] });
    if (opts.adapterInterrupt) adapter.interrupt = opts.adapterInterrupt;

    const current = makeAgent({ agent_status: "idle" });
    const events: ProviderEvent[] = [];
    const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const defaultProc = (): PaneProcessInfo => ({
      pane_id: current.pane_id,
      foreground_process_group_id: 555,
      tty: "/dev/pts/1",
      foreground_processes: [{ pid: 555, name: "fake" }],
    });

    const session = new MuxHarnessSession("s-stop", bindingOf(current, adapter), {
      adapter,
      listAgents: async () => [structuredClone(current)],
      capabilities: () => ({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: true,
        nativeInterrupt: opts.nativeInterrupt ?? false,
      }),
      request: mockBackendRequest(async (method, params) => {
        requests.push({ method, params });
        if (method === "pane.process_info") {
          const proc = opts.getProcessInfo ? opts.getProcessInfo() : defaultProc();
          if (proc && typeof proc === "object" && "type" in proc) return proc;
          return { type: "pane_process_info", process_info: proc };
        }
        if (method === "pane.interrupt" && opts.onPaneInterrupt) {
          return opts.onPaneInterrupt();
        }
        if (method === "agent.prompt") return { type: "agent_prompted", agent: current };
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
      ...(opts.interruptConfirmMs !== undefined ? { interruptConfirmMs: opts.interruptConfirmMs } : {}),
      ...(opts.interruptPollMs !== undefined ? { interruptPollMs: opts.interruptPollMs } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
    cleanups.push(() => session.close());

    await session.open(sessionConfig, "skip");
    await session.live.reconcile();
    await session.prompt({
      clientMessageId: "p1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "run something long" }] },
    });
    current.agent_status = "working";
    current.state_change_seq = 1;
    await session.live.reconcile();
    requests.length = 0;
    events.length = 0;

    return { session, store, current, events, requests };
  }

  it("emits still_working warning after bounded window, marks noticed, and never auto-resends Esc", async () => {
    vi.useFakeTimers();
    const { session, events, requests } = await setupNonNativeSession({ nativeInterrupt: false });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

    await session.interrupt("stop-1");

    // Must query live (uncached) pane.process_info immediately before pane.send_keys, and send Esc ONCE.
    const procChecks = requests.filter((r) => r.method === "pane.process_info");
    expect(procChecks.length).toBeGreaterThanOrEqual(2);
    expect(procChecks.every((r) => r.params?.cached !== true)).toBe(true);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([
      { method: "pane.send_keys", params: { pane_id: "tmux:%1", keys: ["esc"], check_writable: true, expected_pid: 555 } },
    ]);
    expect(events.some((e) => e.type === "request.completed" && e.requestId === "stop-1")).toBe(true);
    expect(events.filter((e) => e.type === "session.notice")).toEqual([]);

    // Before the 3s bounded window elapses, no still_working warning yet.
    await vi.advanceTimersByTimeAsync(2_400);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-pending")).toEqual([]);

    // Once the 3s window elapses with the agent still working, emit exact still_working warning.
    await vi.advanceTimersByTimeAsync(700);
    const notices = events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "interrupt-pending" ? [e.notice] : []));
    expect(notices).toEqual([
      {
        id: "interrupt-pending",
        severity: "warning",
        title: "Interrupt has not ended the turn",
        description: "Sent esc, but the agent is still working; check the attached terminal.",
      },
    ]);
    expect(spyRequested).toHaveBeenCalledWith({ noticed: true });

    // Even after 15 more seconds and reconciles, NEVER auto-resend Esc and NEVER emit a duplicate warning.
    await vi.advanceTimersByTimeAsync(15_000);
    await session.live.reconcile();
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-pending")).toHaveLength(1);
  });

  it("emits no still_working warning when the agent stops within the bounded window", async () => {
    vi.useFakeTimers();
    const { session, store, current, events, requests } = await setupNonNativeSession({ nativeInterrupt: false });

    await session.interrupt("stop-ok");
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);

    // Agent aborts after 400ms.
    await vi.advanceTimersByTimeAsync(400);
    store.append({ id: "u1", kind: "user", text: "run something long" });
    store.append({ id: "a1", kind: "assistant", text: "", end: "aborted" });
    current.agent_status = "idle";
    current.state_change_seq = 2;

    await vi.advanceTimersByTimeAsync(3_500);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-pending")).toEqual([]);
    expect(events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
  });

  it("refuses with zero keys sent when the live foreground PID changes between validateAgent and pane.send_keys", async () => {
    let processCalls = 0;
    let flipAfterValidate = false;
    const { session, events, requests } = await setupNonNativeSession({
      nativeInterrupt: false,
      getProcessInfo: () => {
        processCalls++;
        if (flipAfterValidate && processCalls >= 2) {
          return {
            pane_id: "tmux:%1",
            foreground_process_group_id: 999,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 999, name: "fake" }],
          };
        }
        return {
          pane_id: "tmux:%1",
          foreground_process_group_id: 555,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 555, name: "fake" }],
        };
      },
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");
    processCalls = 0;
    flipAfterValidate = true;

    await session.interrupt("stop-pid-changed");

    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(spyRequested).not.toHaveBeenCalled();
    expect(
      events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "interrupt-failed" ? [e.notice] : [])),
    ).toMatchObject([
      {
        id: "interrupt-failed",
        severity: "error",
        title: "Interrupt could not be delivered",
        description: "The foreground process in the terminal changed",
      },
    ]);
  });

  it("refuses with zero keys sent when a plain shell occupies the pane right before pane.send_keys", async () => {
    let processCalls = 0;
    let switchToShell = false;
    const { session, events, requests } = await setupNonNativeSession({
      nativeInterrupt: false,
      getProcessInfo: () => {
        processCalls++;
        if (switchToShell && processCalls >= 2) {
          return {
            pane_id: "tmux:%1",
            foreground_process_group_id: 555,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 555, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
          };
        }
        return {
          pane_id: "tmux:%1",
          foreground_process_group_id: 555,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 555, name: "fake" }],
        };
      },
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");
    processCalls = 0;
    switchToShell = true;

    await session.interrupt("stop-shell");

    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(spyRequested).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "session.notice" && e.notice.id === "interrupt-failed")).toBe(true);
  });

  it("applies the same pre-write check and bounded confirmation when pane.interrupt returns unknown_method or adapter falls back", async () => {
    vi.useFakeTimers();
    const { session, events, requests } = await setupNonNativeSession({
      nativeInterrupt: true,
      interruptKeys: [],
      adapterInterrupt: async () => ({ type: "fallback", keys: ["esc"] }),
      onPaneInterrupt: () => {
        throw new BackendError("unknown_method", "pane.interrupt not supported");
      },
    });

    await session.interrupt("stop-fallback-watch");
    expect(requests.filter((r) => r.method === "pane.interrupt")).toHaveLength(1);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([
      { method: "pane.send_keys", params: { pane_id: "tmux:%1", keys: ["esc"], check_writable: true, expected_pid: 555 } },
    ]);

    await vi.advanceTimersByTimeAsync(3_100);
    expect(
      events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "interrupt-pending" ? [e.notice] : [])),
    ).toEqual([
      {
        id: "interrupt-pending",
        severity: "warning",
        title: "Interrupt has not ended the turn",
        description: "Sent esc, but the agent is still working; check the attached terminal.",
      },
    ]);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
  });

  it("does not emit a false still_working warning when backend status becomes unknown", async () => {
    vi.useFakeTimers();
    const { session, current, events } = await setupNonNativeSession({ nativeInterrupt: false });

    await session.interrupt("stop-unknown");
    current.agent_status = "unknown";

    await vi.advanceTimersByTimeAsync(3_500);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-pending")).toEqual([]);
  });

  it("keeps polling through a transient idle gap and still emits still_working if the agent returns to working", async () => {
    vi.useFakeTimers();
    const { session, current, events, requests } = await setupNonNativeSession({ nativeInterrupt: false });

    await session.interrupt("stop-transient-idle");
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);

    // Spinner briefly drops between tool calls (transcript has not ended the turn yet).
    current.agent_status = "idle";
    await vi.advanceTimersByTimeAsync(600);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-pending")).toEqual([]);

    // Agent resumes working before the 3s confirm window elapses.
    current.agent_status = "working";
    await vi.advanceTimersByTimeAsync(2_600);

    expect(
      events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "interrupt-pending" ? [e.notice] : [])),
    ).toEqual([
      {
        id: "interrupt-pending",
        severity: "warning",
        title: "Interrupt has not ended the turn",
        description: "Sent esc, but the agent is still working; check the attached terminal.",
      },
    ]);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
  });

  it("cancels the interrupt watch timer on session.freeze() while preserving prompt idempotency records", async () => {
    vi.useFakeTimers();
    const { session, events, requests } = await setupNonNativeSession({ nativeInterrupt: false });
    const spyReconcile = vi.spyOn(session.live, "reconcile");

    await session.interrupt("stop-before-freeze");
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);

    session.freeze("The bound agent was replaced", "Replacement detected.");
    spyReconcile.mockClear();

    // Advance past the 3s window: watch timer was cleared on freeze, so no poll or interrupt-pending fires.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(spyReconcile).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-pending")).toEqual([]);

    // Prompt idempotency cache survives freeze: replaying "p1" returns its ended-turn replay without hitting backend.
    const beforeReplay = requests.length;
    await session.prompt({
      clientMessageId: "p1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "run something long" }] },
    });
    expect(requests.length).toBe(beforeReplay);
    expect(
      events.filter((e) => e.type === "session.prompt_result" && e.clientMessageId === "p1"),
    ).toMatchObject([{ result: { type: "failed", error: { code: "delivery_uncertain" } } }]);
  });
});

describe("Context display for custom / proxy models in Claude and MuxHarnessSession (#247)", () => {
  const line = (obj: Record<string, unknown>) => JSON.stringify(obj);

  it("never fabricates 200k for unknown/proxy models in Claude transcripts and extracts exact cost-state.modelUsage contextWindow", () => {
    expect(claudeContextWindowMax("my-proxy/deepseek-v3")).toBeUndefined();
    expect(claudeContextWindowMax("glm-4.7")).toBeUndefined();
    expect(claudeContextWindowMax("auto/minimax-m3.1-flash[1m]")).toBe(1_000_000);
    expect(claudeContextWindowMax("claude-opus-4-6")).toBe(200_000);

    // 1. Unknown proxy model without cost-state contextWindow -> reports used tokens only, NO fabricated max.
    const unknownLines = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-12-12T10:00:00.000Z",
        message: { role: "user", content: "hi" },
      }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-12T10:00:01.000Z",
        message: {
          id: "m1",
          model: "my-proxy/deepseek-v3",
          role: "assistant",
          content: [{ type: "text", text: "hello" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 12_000, output_tokens: 400, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 500 },
        },
      }),
    ];

    const fullUnknown = parseClaudeSnapshot(unknownLines, "claude:proxy-1");
    expect(fullUnknown.usage).toEqual({
      inputTokens: 12_000,
      cachedInputTokens: 30_000,
      outputTokens: 400,
      contextWindowUsedTokens: 42_500,
    });
    expect("contextWindowMaxTokens" in (fullUnknown.usage ?? {})).toBe(false);

    const incUnknown = createClaudeIncrementalParser("claude:proxy-1");
    const incCtx = { path: "/tmp/proxy-1.jsonl" };
    const incUnknownState = incUnknown.createState(incCtx);
    incUnknown.fold(incUnknownState, unknownLines, 0, incCtx);
    expect(incUnknown.toSnapshot(incUnknownState, incCtx).usage).toEqual(fullUnknown.usage);

    // 2. Proxy model WITH cost-state.modelUsage[model].contextWindow -> uses exact reported context window
    //    in both full and incremental parsers.
    const withCostStateLines = [
      ...unknownLines,
      line({
        type: "cost-state",
        totalCostUSD: 0.05,
        modelUsage: {
          "my-proxy/deepseek-v3": { contextWindow: 131_072 },
          "ignored-zero": { contextWindow: 0 },
        },
      }),
    ];
    const fullKnown = parseClaudeSnapshot(withCostStateLines, "claude:proxy-2");
    expect(fullKnown.usage).toEqual({
      inputTokens: 12_000,
      cachedInputTokens: 30_000,
      outputTokens: 400,
      totalCostUsd: 0.05,
      contextWindowUsedTokens: 42_500,
      contextWindowMaxTokens: 131_072,
    });

    const incKnown = createClaudeIncrementalParser("claude:proxy-2");
    const incKnownCtx = { path: "/tmp/proxy-2.jsonl" };
    const incKnownState = incKnown.createState(incKnownCtx);
    incKnown.fold(incKnownState, unknownLines, 0, incKnownCtx);
    incKnown.fold(incKnownState, [withCostStateLines[2]!], unknownLines.length, incKnownCtx);
    expect(incKnown.toSnapshot(incKnownState, incKnownCtx).usage).toEqual(fullKnown.usage);

    // 3. Transcript-reported cost-state contextWindow overrides regex default (e.g. 1M Opus logged without [1m]).
    const opus1mLines = [
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: null,
        timestamp: "2026-12-12T10:00:01.000Z",
        message: {
          id: "m1",
          model: "claude-opus-4-6",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 100_000, output_tokens: 500, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0 },
        },
      }),
      line({
        type: "cost-state",
        totalCostUSD: 0.2,
        modelUsage: { "claude-opus-4-6": { contextWindow: 1_000_000 } },
      }),
    ];
    expect(parseClaudeSnapshot(opus1mLines, "claude:opus-1m").usage?.contextWindowMaxTokens).toBe(1_000_000);
  });

  async function openTelemetrySession(opts: {
    model: string;
    usage: TranscriptUsage;
    cacheModels?: Array<{ id: string; label: string; provider?: string; contextWindow?: number }>;
  }) {
    const transcript = new FakeTranscript();
    transcript.model = opts.model;
    transcript.set([{ id: "a1", kind: "assistant", text: "Hello" }]);
    const baseAdapter = makeFakeAdapter(transcript);
    const adapter: HarnessAdapter = {
      ...baseAdapter,
      openTranscript(locator) {
        const reader = baseAdapter.openTranscript(locator);
        return {
          ...reader,
          async snapshot(signal) {
            const snap = await reader.snapshot(signal);
            return { ...snap, usage: opts.usage };
          },
        };
      },
    };
    const modelCache = new ModelCache();
    if (opts.cacheModels) {
      modelCache.update({
        model: opts.cacheModels[0]?.id ?? null,
        thinkingLevel: null,
        models: opts.cacheModels.map((m) => ({ ...m, thinkingLevels: [] })),
      });
    }
    const agent = makeAgent();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-ctx", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 77,
              tty: "/dev/pts/fake",
              foreground_processes: [{ pid: 77, name: "fake" }],
            },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
      modelCache,
      negotiatedCapabilities: ["prompt.message", "session.list", "session.persistence", "session.metrics"],
    });
    cleanups.push(() => session.close());
    await session.open(sessionConfig, "skip");
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.metrics")).toBe(true));
    return { events };
  }

  it("shows token-only Context row in session.metrics without fabricating contextWindowMaxTokens when limit is unknown", async () => {
    const { events } = await openTelemetrySession({
      model: "my-proxy/deepseek-v3",
      usage: { inputTokens: 12_000, outputTokens: 400, contextWindowUsedTokens: 42_500 },
    });

    const usageEv = events.find((e) => e.type === "session.usage");
    expect(usageEv).toEqual({
      type: "session.usage",
      sessionId: "s-ctx",
      usage: { inputTokens: 12_000, outputTokens: 400, contextWindowUsedTokens: 42_500 },
    });

    const metricsEv = events.find((e) => e.type === "session.metrics");
    expect(metricsEv).toEqual({
      type: "session.metrics",
      sessionId: "s-ctx",
      metrics: [
        { label: "Model", value: "deepseek-v3" },
        { label: "Context", value: "42.5k tokens" },
      ],
    });
  });

  it("resolves reliable ModelCache contextWindow via case-insensitive or unambiguous bare-id match, and refuses ambiguous matches", async () => {
    // Case-insensitive match
    const ci = await openTelemetrySession({
      model: "MY-PROXY/Qwen3-Coder",
      usage: { inputTokens: 1_000, outputTokens: 200, contextWindowUsedTokens: 50_000 },
      cacheModels: [{ id: "my-proxy/qwen3-coder", label: "Qwen3 Coder", contextWindow: 256_000 }],
    });
    expect(ci.events.find((e) => e.type === "session.usage")).toMatchObject({
      usage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 256_000 },
    });
    expect(ci.events.find((e) => e.type === "session.metrics")).toMatchObject({
      metrics: [
        { label: "Model", value: "Qwen3-Coder" },
        { label: "Context", value: "50.0k / 256k (20%)", tone: "default" },
      ],
    });

    // Unambiguous bare-id match when proxy strips prefix
    const bare = await openTelemetrySession({
      model: "qwen3-coder",
      usage: { inputTokens: 1_000, outputTokens: 200, contextWindowUsedTokens: 50_000 },
      cacheModels: [{ id: "my-proxy/qwen3-coder", label: "Qwen3 Coder", contextWindow: 256_000 }],
    });
    expect(bare.events.find((e) => e.type === "session.usage")).toMatchObject({
      usage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 256_000 },
    });

    // A window the adapter only inferred from the model name yields to the live model list, and stands without one.
    const inferredUsage = { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 200_000, contextWindowMaxInferred: true };
    const inferred = await openTelemetrySession({
      model: "my-proxy/qwen3-coder",
      usage: inferredUsage,
      cacheModels: [{ id: "my-proxy/qwen3-coder", label: "Qwen3 Coder", contextWindow: 256_000 }],
    });
    expect(inferred.events.find((e) => e.type === "session.usage")).toMatchObject({
      usage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 256_000 },
    });
    const inferredOnly = await openTelemetrySession({ model: "my-proxy/qwen3-coder", usage: inferredUsage });
    expect(inferredOnly.events.find((e) => e.type === "session.usage")).toEqual({
      type: "session.usage",
      sessionId: "s-ctx",
      usage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 200_000 },
    });

    // Ambiguous bare-id across two providers -> NEVER guesses; falls back to token-only Context row.
    const ambig = await openTelemetrySession({
      model: "qwen3-coder",
      usage: { inputTokens: 1_000, outputTokens: 200, contextWindowUsedTokens: 50_000 },
      cacheModels: [
        { id: "proxy-a/qwen3-coder", label: "Qwen3 A", contextWindow: 128_000 },
        { id: "proxy-b/qwen3-coder", label: "Qwen3 B", contextWindow: 256_000 },
      ],
    });
    expect(ambig.events.find((e) => e.type === "session.usage")).toEqual({
      type: "session.usage",
      sessionId: "s-ctx",
      usage: { inputTokens: 1_000, outputTokens: 200, contextWindowUsedTokens: 50_000 },
    });
    expect(ambig.events.find((e) => e.type === "session.metrics")).toEqual({
      type: "session.metrics",
      sessionId: "s-ctx",
      metrics: [
        { label: "Model", value: "qwen3-coder" },
        { label: "Context", value: "50.0k tokens" },
      ],
    });
  });
});
