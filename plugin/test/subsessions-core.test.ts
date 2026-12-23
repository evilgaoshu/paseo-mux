import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import type { PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { DiscoveredSubagent, ParentSubagentSpawn, SubagentSupport } from "../server/harness/subagent-types.js";
import type { TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "../server/harness/types.js";
import { bindingOf } from "../server/binding.js";
import { createMuxProvider } from "../server/provider.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { SubsessionRegistry } from "../server/subsession-registry.js";
import { DEFAULT_MAX_SUBAGENT_BYTES, DEFAULT_MAX_SUBAGENT_ITEMS, selectBoundedChildRows } from "../server/subsessions.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";

function makeMockBackendClient(agents: readonly AgentInfo[]): {
  client: PaneBackendClient;
  requests: Array<{ method: string; params?: Record<string, unknown> }>;
} {
  const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const client: PaneBackendClient = {
    ping: async () => ({ type: "pong", version: "0.1.0", protocol: 1 }),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    request: mockBackendRequest(async (method, params) => {
      requests.push({ method, params });
      if (method === "agent.list") return { type: "agents", agents: [...agents] };
      if (method === "pane.list") return { type: "panes", panes: [] };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agents[0]?.pane_id ?? "pane-1",
            foreground_process_group_id: 100,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      return { type: "ok" };
    }),
    subscribe: () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    dispose: () => {},
  };
  return { client, requests };
}

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-1",
    name: "fake-demo",
    agent: FAKE_HARNESS_ID,
    title: "Fake Demo",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "pane-1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot {
  return {
    items: [],
    timestamps: {},
    chainHead: null,
    chainIds: [],
    turnState: "idle",
    extendsPrevious: () => true,
    ...overrides,
  };
}

function makeMemoryReader(snap: TranscriptSnapshot | Error): TranscriptReader {
  return {
    async snapshot() {
      if (snap instanceof Error) throw snap;
      return snap;
    },
    subscribe: () => () => {},
    close() {},
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (!predicate()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function buildFakeSubagentAdapter(opts: {
  parentSnapshot: TranscriptSnapshot;
  discover: SubagentSupport["discover"];
  childSnapshots: Map<string, TranscriptSnapshot | Error>;
  supportsNesting?: boolean;
  childTurnState?: SubagentSupport["childTurnState"];
}) {
  const base = makeFakeAdapter();
  const subagents: SubagentSupport = {
    supportsNesting: opts.supportsNesting ?? false,
    discover: opts.discover,
    openSubagentTranscript: (locator) =>
      makeMemoryReader(opts.childSnapshots.get(locator.path) ?? new Error("missing child")),
    childTurnState:
      opts.childTurnState ??
      (({ discovered, childSnapshot, parentSpawn }) => {
        if (childSnapshot.unreadable) return null;
        if (parentSpawn?.parentOutcome) return parentSpawn.parentOutcome;
        if (childSnapshot.lastTurnEnd === "aborted") return "canceled";
        if (childSnapshot.lastTurnEnd === "error") return "failed";
        if (childSnapshot.turnState === "idle" && childSnapshot.lastTurnEnd === "completed") return "completed";
        if (discovered.statusHint) return discovered.statusHint;
        return "running";
      }),
  };
  return {
    ...base,
    openTranscript: (_locator: TranscriptLocator) => makeMemoryReader(opts.parentSnapshot),
    subagents,
  };
}

describe("subsession core contract, routing, isolation & caps", () => {
  it("advertises session.subsession ONLY for adapters declaring subagents", () => {
    expect(capabilitiesFor(claudeAdapter)).toContain("session.subsession");
    expect(capabilitiesFor(agyAdapter)).toContain("session.subsession");
    expect(capabilitiesFor(codexAdapter)).not.toContain("session.subsession");
    expect(capabilitiesFor(piAdapter)).not.toContain("session.subsession");
    expect(capabilitiesFor(genericAdapter)).not.toContain("session.subsession");
    expect(capabilitiesFor(makeFakeAdapter())).not.toContain("session.subsession");
  });

  it("enforces read-only routing: prompt/interrupt/permission/configure/open/close on subsession write ZERO bytes to terminal/backend", async () => {
    const spawn: ParentSubagentSpawn = {
      toolCallId: "toolu-sub-1",
      timelineItemId: "parent:tool:1",
      title: "Explore",
      description: "Inspect files",
      parentOutcome: "completed",
    };
    const parentSnapshot = makeSnapshot({
      items: [
        { id: "parent:u1", type: "user_message", text: "go" },
        {
          id: "parent:tool:1",
          type: "tool_call",
          callId: "toolu-sub-1",
          name: "Agent",
          detail: { type: "sub_agent", subAgentType: "Explore", description: "Inspect files", log: "done" },
          status: "completed",
          error: null,
        },
      ],
      timestamps: { "parent:u1": "2026-12-19T10:00:00.000Z", "parent:tool:1": "2026-12-19T10:00:01.000Z" },
      chainIds: ["parent:u1", "parent:tool:1"],
      chainHead: "parent:tool:1",
      lastTurnEnd: "completed",
      lastTurnEndId: "parent:tool:1",
      subagentSpawns: [spawn],
    });
    const childSnap = makeSnapshot({
      items: [{ id: "child:a1", type: "assistant_message", text: "found it" }],
      timestamps: { "child:a1": "2026-12-19T10:00:02.000Z" },
      chainIds: ["child:a1"],
      chainHead: "child:a1",
      lastTurnEnd: "completed",
      lastTurnEndId: "child:a1",
    });
    const adapter = {
      ...buildFakeSubagentAdapter({
        parentSnapshot,
        discover: async () => [
          {
            canonicalId: "toolu-sub-1",
            parentCanonicalId: null,
            toolCallId: "toolu-sub-1",
            parentTimelineItemId: "parent:tool:1",
            locator: { path: "memory://child-1", nativeSessionKey: "sub-1" },
            title: "Explore",
            description: "Inspect files",
          },
        ],
        childSnapshots: new Map([["memory://child-1", childSnap]]),
      }),
      launch: { kind: FAKE_HARNESS_ID, args: () => [] },
    };

    const backend = makeMockBackendClient([makeAgent()]);
    const provider = createMuxProvider(adapter, async () => "/tmp/fake.sock", {
      createClient: async () => backend.client,
    });
    const conn = await provider.connect({
      versions: [1],
      capabilities: [...capabilitiesFor(adapter)],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((ev) => events.push(ev));

    try {
      const binding = bindingOf(makeAgent(), adapter);
      await conn.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "main-1",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "main-1"));

      const childOpened = events.find(
        (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
          e.type === "session.opened" && e.sessionId === "toolu-sub-1",
      );
      expect(childOpened).toBeDefined();
      expect(childOpened?.parentSessionId).toBe("main-1");
      expect(childOpened?.toolCallId).toBe("toolu-sub-1");
      expect(childOpened?.capabilities).toEqual([]);
      expect(childOpened?.restoration).toBe("parent");

      // Parent's tool_call row must carry the linked childSessionId.
      const parentToolRow = events.find(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" && e.sessionId === "main-1" && e.item.id === "parent:tool:1",
      );
      expect(parentToolRow?.item.type === "tool_call" && parentToolRow.item.detail.type === "sub_agent" ? parentToolRow.item.detail.childSessionId : null).toBe("toolu-sub-1");

      // Child events must arrive BEFORE parent session.ready.
      const childReadyIdx = events.findIndex((e) => e.type === "session.ready" && e.sessionId === "toolu-sub-1");
      const parentReadyIdx = events.findIndex((e) => e.type === "session.ready" && e.sessionId === "main-1");
      expect(childReadyIdx).toBeGreaterThan(-1);
      expect(childReadyIdx).toBeLessThan(parentReadyIdx);

      // Reset backend call log; assert ZERO backend/terminal requests for every subsession input.
      backend.requests.length = 0;

      await conn.send({
        type: "session.prompt",
        sessionId: "toolu-sub-1",
        prompt: { clientMessageId: "cm-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hack" }] } },
      });
      await conn.send({
        type: "session.prompt",
        sessionId: "toolu-sub-1",
        prompt: { clientMessageId: "cm-2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "steer" }] } },
      });
      await conn.send({ type: "session.interrupt", requestId: "int-1", sessionId: "toolu-sub-1" });
      await conn.send({
        type: "session.permission",
        sessionId: "toolu-sub-1",
        permissionId: "perm-1",
        response: { behavior: "allow" },
      });
      await conn.send({
        type: "session.configure",
        requestId: "cfg-1",
        sessionId: "toolu-sub-1",
        changes: { model: "other" },
      });
      await conn.send({
        type: "session.open",
        requestId: "reopen-sub",
        sessionId: "toolu-sub-1",
        config: sessionConfig,
        history: "skip",
      });
      await conn.send({ type: "session.can_stop_runtime", requestId: "stop-check", sessionId: "toolu-sub-1" });
      await conn.send({ type: "session.close", requestId: "close-sub", sessionId: "toolu-sub-1" });
      await waitFor(() => events.some((e) => e.type === "request.completed" && e.requestId === "close-sub"));

      // Post-close prompt must also write zero bytes.
      await conn.send({
        type: "session.prompt",
        sessionId: "toolu-sub-1",
        prompt: { clientMessageId: "cm-3", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "late" }] } },
      });
      await waitFor(() => events.some((e) => e.type === "session.prompt_result" && e.clientMessageId === "cm-3"));

      const writeMethods = backend.requests.filter((r) =>
        ["pane.send_text", "pane.send_keys", "pane.guarded_send_keys", "pane.interrupt", "agent.prompt", "agent.start"].includes(r.method),
      );
      expect(writeMethods).toEqual([]);
      expect(backend.requests.filter((r) => r.method !== "agent.list" && r.method !== "pane.process_info")).toEqual([]);

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          sessionId: "toolu-sub-1",
          clientMessageId: "cm-1",
          result: expect.objectContaining({
            type: "failed",
            error: expect.objectContaining({ code: "not_written", message: expect.stringMatching(/read-only/i) }),
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          sessionId: "toolu-sub-1",
          clientMessageId: "cm-2",
          result: expect.objectContaining({
            type: "failed",
            error: expect.objectContaining({ code: "not_written", message: expect.stringMatching(/read-only/i) }),
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "request.failed", requestId: "int-1", error: expect.objectContaining({ message: expect.stringMatching(/read-only/i) }) }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "request.failed", requestId: "cfg-1", error: expect.objectContaining({ message: expect.stringMatching(/read-only/i) }) }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "request.failed", requestId: "reopen-sub", error: expect.objectContaining({ message: expect.stringMatching(/read-only/i) }) }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: "session.can_stop_runtime", requestId: "stop-check", sessionId: "toolu-sub-1", canStop: true }),
      );
      expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "toolu-sub-1" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "request.completed", requestId: "close-sub" }));

      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      await conn.close();
    }
  });

  it("holds historical subsession replay until flushHistory on muxBind (replay-live)", async () => {
    const parentSnapshot = makeSnapshot({
      items: [
        {
          id: "parent:tool:1",
          type: "tool_call",
          callId: "tu-bind-1",
          name: "Agent",
          detail: { type: "sub_agent", subAgentType: "Explore", log: "ok" },
          status: "completed",
          error: null,
        },
      ],
      chainIds: ["parent:tool:1"],
      chainHead: "parent:tool:1",
      subagentSpawns: [{ toolCallId: "tu-bind-1", timelineItemId: "parent:tool:1", parentOutcome: "completed" }],
    });
    const childSnap = makeSnapshot({
      items: [{ id: "c:1", type: "assistant_message", text: "bound child" }],
      chainIds: ["c:1"],
      chainHead: "c:1",
      lastTurnEnd: "completed",
    });
    const adapter = buildFakeSubagentAdapter({
      parentSnapshot,
      discover: async () => [
        {
          canonicalId: "tu-bind-1",
          parentCanonicalId: null,
          toolCallId: "tu-bind-1",
          parentTimelineItemId: "parent:tool:1",
          locator: { path: "memory://bind-child", nativeSessionKey: "bind-child" },
        },
      ],
      childSnapshots: new Map([["memory://bind-child", childSnap]]),
    });

    const events: ProviderEvent[] = [];
    const agent = makeAgent();
    const session = new MuxHarnessSession("bind-main", bindingOf(agent, adapter), {
      adapter,
      bindHistoryDelayMs: 60_000,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.bind(sessionConfig, "req-bind");
      // Before flushHistory, no child session.opened should have escaped!
      expect(events.some((e) => e.type === "session.opened" && e.sessionId === "tu-bind-1")).toBe(false);
      session.flushHistory("chat_ready");
      expect(events.some((e) => e.type === "session.opened" && e.sessionId === "tu-bind-1")).toBe(true);
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === "tu-bind-1")).toBe(true);
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "tu-bind-1" && e.state === "completed")).toBe(true);
    } finally {
      session.close();
    }
  });

  it("preserves deterministic subsession IDs across reopen (no duplicate subsessions) and disambiguates simultaneous live collisions", async () => {
    const registry = new SubsessionRegistry();
    const id1 = registry.allocate("parent-A", "toolu-same", () => false);
    expect(id1).toBe("toolu-same");

    // Simultaneous second live parent gets disambiguated ID (no ProviderRuntime collision).
    const id2 = registry.allocate("parent-B", "toolu-same", () => false);
    expect(id2).toBe("parent-B:toolu-same");

    // After parent-A closes and releases, reopen on parent-C reuses canonical ID cleanly (dedup in Paseo).
    registry.release(id1);
    const id3 = registry.allocate("parent-C", "toolu-same", () => false);
    expect(id3).toBe("toolu-same");

    // End-to-end reopen on one provider connection: open -> close -> reopen emits identical childSessionId once per open.
    const parentSnapshot = makeSnapshot({
      items: [
        {
          id: "p:t1",
          type: "tool_call",
          callId: "tu-stable",
          name: "Agent",
          detail: { type: "sub_agent", log: "" },
          status: "completed",
          error: null,
        },
      ],
      chainIds: ["p:t1"],
      chainHead: "p:t1",
      subagentSpawns: [{ toolCallId: "tu-stable", timelineItemId: "p:t1", parentOutcome: "completed" }],
    });
    const childSnap = makeSnapshot({
      items: [
        { id: "c:1", type: "assistant_message", text: "a".repeat(200) },
        { id: "c:2", type: "assistant_message", text: "b".repeat(200) },
      ],
      chainIds: ["c:1", "c:2"],
      chainHead: "c:2",
      lastTurnEnd: "completed",
    });
    const adapter = buildFakeSubagentAdapter({
      parentSnapshot,
      discover: async () => [
        {
          canonicalId: "tu-stable",
          parentCanonicalId: null,
          toolCallId: "tu-stable",
          parentTimelineItemId: "p:t1",
          locator: { path: "memory://stable", nativeSessionKey: "stable" },
        },
      ],
      childSnapshots: new Map([["memory://stable", childSnap]]),
    });
    const backend = makeMockBackendClient([makeAgent()]);
    const provider = createMuxProvider(adapter, async () => "/tmp/fake.sock", { createClient: async () => backend.client });
    const conn = await provider.connect({ versions: [1], capabilities: [...capabilitiesFor(adapter)] });
    const events: ProviderEvent[] = [];
    conn.onEvent((ev) => events.push(ev));
    try {
      const binding = bindingOf(makeAgent(), adapter);
      await conn.send({
        type: "session.open",
        requestId: "r-open-1",
        sessionId: "main-reopen",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "main-reopen"));
      const firstOpens = events.filter((e) => e.type === "session.opened" && e.sessionId !== "main-reopen");
      expect(firstOpens.map((e) => (e.type === "session.opened" ? e.sessionId : ""))).toEqual(["tu-stable"]);

      await conn.send({ type: "session.close", requestId: "r-close-1", sessionId: "main-reopen" });
      await waitFor(() => events.some((e) => e.type === "request.completed" && e.requestId === "r-close-1"));
      events.length = 0;

      await conn.send({
        type: "session.open",
        requestId: "r-open-2",
        sessionId: "main-reopen",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "main-reopen"));
      const secondOpens = events.filter((e) => e.type === "session.opened" && e.sessionId !== "main-reopen");
      expect(secondOpens.map((e) => (e.type === "session.opened" ? e.sessionId : ""))).toEqual(["tu-stable"]);
    } finally {
      await conn.close();
    }

    // Also verify per-child byte cap triggers size-limit truncation notice.
    const byteEvents: ProviderEvent[] = [];
    const byteSession = new MuxHarnessSession("byte-cap", bindingOf(makeAgent(), adapter), {
      adapter,
      subsessionMaxItems: 100,
      subsessionMaxBytes: 300,
      listAgents: async () => [makeAgent()],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => byteEvents.push(ev),
    });
    try {
      await byteSession.open(sessionConfig, "replay");
      const truncNotice = byteEvents.find(
        (e) => e.type === "timeline.item" && e.sessionId === "tu-stable" && e.item.id === "tu-stable:truncated",
      );
      expect(truncNotice?.type === "timeline.item" && truncNotice.item.type === "notification" ? truncNotice.item.message : "").toContain("size limit");
    } finally {
      byteSession.close();
    }
  });

  it("isolates main session from child model/usage/title/unreadable/errors and skips remote panes completely", async () => {
    let discoverCalls = 0;
    const parentSnapshot = makeSnapshot({
      items: [
        { id: "p:u1", type: "user_message", text: "hi" },
        {
          id: "p:t1",
          type: "tool_call",
          callId: "tu-bad",
          name: "Agent",
          detail: { type: "sub_agent", log: "" },
          status: "completed",
          error: null,
        },
      ],
      chainIds: ["p:u1", "p:t1"],
      chainHead: "p:t1",
      model: "parent-model",
      title: "Parent Title",
      usage: { inputTokens: 10, outputTokens: 5 },
      subagentSpawns: [{ toolCallId: "tu-bad", timelineItemId: "p:t1", parentOutcome: null }],
    });

    const unreadableChild = makeSnapshot({
      turnState: "unknown",
      unreadable: "oversized",
      model: "evil-child-model",
      title: "Evil Child Title",
      usage: { inputTokens: 999_999, outputTokens: 999_999 },
    });

    const adapter = buildFakeSubagentAdapter({
      parentSnapshot,
      discover: async () => {
        discoverCalls++;
        return [
          {
            canonicalId: "tu-bad",
            parentCanonicalId: null,
            toolCallId: "tu-bad",
            parentTimelineItemId: "p:t1",
            locator: { path: "memory://bad-child", nativeSessionKey: "bad-child" },
          },
        ];
      },
      childSnapshots: new Map([["memory://bad-child", unreadableChild]]),
    });

    // 1. Remote pane MUST make zero discover() calls.
    const remoteEvents: ProviderEvent[] = [];
    const remoteAgent = makeAgent({ terminal_id: "hc:remote-box/term-1", pane_id: "hc:remote-box/pane-1" });
    const remoteSession = new MuxHarnessSession("remote-1", bindingOf(remoteAgent, adapter), {
      adapter,
      listAgents: async () => [],
      request: mockBackendRequest(async () => ({})),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => remoteEvents.push(ev),
    });
    try {
      await remoteSession.open(sessionConfig, "replay");
      expect(discoverCalls).toBe(0);
    } finally {
      remoteSession.close();
    }

    // 2. Local pane with unreadable child: parent stays active (NOT frozen!), keeps parent model/title/usage,
    //    and child emits warning item WITHOUT a false "completed" turn.
    const localEvents: ProviderEvent[] = [];
    const localAgent = makeAgent();
    const localSession = new MuxHarnessSession("local-iso", bindingOf(localAgent, adapter), {
      adapter,
      listAgents: async () => [localAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => localEvents.push(ev),
    });
    try {
      await localSession.open(sessionConfig, "replay");
      expect(discoverCalls).toBe(1);
      expect(localSession.state.outcome).toBe("active");
      expect(localSession.state.snapshot?.model).toBe("parent-model");
      expect(localSession.state.snapshot?.title).toBe("Parent Title");
      expect(localSession.state.snapshot?.usage?.inputTokens).toBe(10);
      expect(localSession.state.tracker.activeTurn).toBeNull();

      const childWarn = localEvents.find(
        (e) => e.type === "timeline.item" && e.sessionId === "tu-bad" && e.item.type === "notification",
      );
      expect(childWarn).toBeDefined();
      const childCompleted = localEvents.find(
        (e) => e.type === "session.turn" && e.sessionId === "tu-bad" && e.state === "completed",
      );
      expect(childCompleted).toBeUndefined();

      // Post-open parent snapshot update must retain admitted `childSessionId` on the parent `sub_agent` card.
      const nextSnap = makeSnapshot({
        ...parentSnapshot,
        items: [...parentSnapshot.items, { id: "p:a2", type: "assistant_message", text: "more output" }],
        chainIds: [...parentSnapshot.chainIds, "p:a2"],
        chainHead: "p:a2",
      });
      const transformed = localSession.transformSnapshot(nextSnap);
      const retainedTool = transformed.items.find((i) => i.id === "p:t1");
      expect(retainedTool?.type === "tool_call" && retainedTool.detail.type === "sub_agent" ? retainedTool.detail.childSessionId : null).toBe("tu-bad");

      // Later freeze on active parent with unreadable/unsettled child MUST emit `canceled` BEFORE `session.closed`.
      localSession.freeze("Agent exited", "The agent stopped.");
      const cancelIdx = localEvents.findIndex((e) => e.type === "session.turn" && e.sessionId === "tu-bad" && e.state === "canceled");
      const closedIdx = localEvents.findIndex((e) => e.type === "session.closed" && e.sessionId === "tu-bad");
      expect(cancelIdx).toBeGreaterThan(-1);
      expect(closedIdx).toBeGreaterThan(cancelIdx);
      expect(localEvents.some((e) => e.type === "session.turn" && e.sessionId === "tu-bad" && e.state === "completed")).toBe(false);
    } finally {
      localSession.close();
    }

    // 3. Host without negotiated "session.subsession" capability MUST NOT discover or open subsessions.
    const unnegotiatedEvents: ProviderEvent[] = [];
    const unnegotiatedSession = new MuxHarnessSession("no-sub-cap", bindingOf(localAgent, adapter), {
      adapter,
      negotiatedCapabilities: ["prompt.message", "timeline.plugin"],
      listAgents: async () => [localAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => unnegotiatedEvents.push(ev),
    });
    try {
      await unnegotiatedSession.open(sessionConfig, "replay");
      expect(discoverCalls).toBe(1);
      expect(unnegotiatedEvents.filter((e) => e.type === "session.opened").map((e) => (e.type === "session.opened" ? e.sessionId : ""))).toEqual(["no-sub-cap"]);
    } finally {
      unnegotiatedSession.close();
    }
  });

  it("enforces subagent count cap (most recent), per-child item/byte caps with middle notice, and dead-parent replay cancellation", async () => {
    const spawns: ParentSubagentSpawn[] = [1, 2, 3].map((i) => ({
      toolCallId: `tu-${i}`,
      timelineItemId: `p:t:${i}`,
      parentOutcome: i === 3 ? "completed" : null,
    }));
    const parentSnapshot = makeSnapshot({
      items: spawns.map((s) => ({
        id: s.timelineItemId,
        type: "tool_call" as const,
        callId: s.toolCallId,
        name: "Agent",
        detail: { type: "sub_agent" as const, log: "" },
        status: "completed" as const,
        error: null,
      })),
      chainIds: spawns.map((s) => s.timelineItemId),
      chainHead: spawns.at(-1)!.timelineItemId,
      subagentSpawns: spawns,
    });
    const bigChild = makeSnapshot({
      items: [
        { id: "c3:1", type: "user_message" as const, text: "task instruction" },
        { id: "c3:2", type: "assistant_message" as const, text: "step 2" },
        { id: "c3:3", type: "assistant_message" as const, text: "step 3" },
        { id: "c3:4", type: "assistant_message" as const, text: "step 4" },
        { id: "c3:5", type: "assistant_message" as const, text: "final conclusion" },
      ],
      chainIds: ["c3:1", "c3:2", "c3:3", "c3:4", "c3:5"],
      chainHead: "c3:5",
      lastTurnEnd: "completed",
    });
    const runningChild = makeSnapshot({
      items: [{ id: "c2:1", type: "user_message", text: "still going" }],
      chainIds: ["c2:1"],
      chainHead: "c2:1",
      turnState: "working",
    });

    const adapter = buildFakeSubagentAdapter({
      parentSnapshot,
      discover: async () =>
        spawns.map((s, idx) => ({
          canonicalId: s.toolCallId,
          parentCanonicalId: null,
          toolCallId: s.toolCallId,
          parentTimelineItemId: s.timelineItemId,
          locator: { path: `memory://c-${idx + 1}`, nativeSessionKey: `c-${idx + 1}` },
        })),
      childSnapshots: new Map([
        ["memory://c-1", bigChild],
        ["memory://c-2", runningChild],
        ["memory://c-3", bigChild],
      ]),
    });

    // Dead parent (listAgents returns []) -> opens readonly; child 1 omitted (earliest), child 2 cancels (NOT completed!), child 3 completes with head + middle notice + tail.
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("dead-capped", bindingOf(makeAgent(), adapter), {
      adapter,
      subsessionMaxCount: 2,
      subsessionMaxItems: 2,
      listAgents: async () => [],
      request: mockBackendRequest(async () => ({})),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });
    try {
      await session.open(sessionConfig, "replay");
      expect(session.state.outcome).toBe("readonly");

      const openedChildren = events.filter((e) => e.type === "session.opened" && e.sessionId !== "dead-capped");
      expect(openedChildren.map((e) => (e.type === "session.opened" ? e.sessionId : ""))).toEqual(["tu-2", "tu-3"]);

      // Cap notice emitted on parent describes keeping most recent sub-agents.
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.notice",
          sessionId: "dead-capped",
          notice: expect.objectContaining({
            id: "subagent-count-capped",
            description: expect.stringMatching(/most recent 2 sub-agents.*earlier sub-agents are omitted/i),
          }),
        }),
      );

      // Child 3 keeps task instruction (c3:1), omission notice at index 1, and final conclusion (c3:5) at index 2.
      const c3Items = events.filter((e) => e.type === "timeline.item" && e.sessionId === "tu-3");
      expect(c3Items.map((e) => (e.type === "timeline.item" ? e.item.id : ""))).toEqual([
        "c3:1",
        "tu-3:truncated",
        "c3:5",
      ]);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-3", state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-3" }));

      // Child 2 (no terminal evidence on dead parent) settles as canceled, NEVER completed.
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-2", state: "canceled" }));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "tu-2" && e.state === "completed")).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-2" }));
    } finally {
      session.close();
    }
  });

  it("keeps task prompt + most recent items + full final conclusion with middle omission notice and handles oversized items", () => {
    // 1. 260-step subagent ending with a 5000-char conclusion (review repro) under default 200-item / 2 MiB budget.
    const conclusion = `FINAL CONCLUSION: ${"x".repeat(4982)}`;
    expect(conclusion.length).toBe(5000);
    const rows260 = [
      { item: { id: "step:0", type: "user_message" as const, text: "Investigate all modules and write a full report." }, timestamp: "2026-12-19T10:00:00.000Z" },
      ...Array.from({ length: 258 }, (_, i) => ({
        item: { id: `step:${i + 1}`, type: "assistant_message" as const, text: `Intermediate step ${i + 1}` },
        timestamp: "2026-12-19T10:01:00.000Z",
      })),
      { item: { id: "step:259", type: "assistant_message" as const, text: conclusion }, timestamp: "2026-12-19T10:02:00.000Z" },
    ];
    const bounded260 = selectBoundedChildRows(rows260, "sub-260", DEFAULT_MAX_SUBAGENT_ITEMS, DEFAULT_MAX_SUBAGENT_BYTES);
    // 1 head + 1 middle omission notice + 199 most recent items = 201 rows.
    expect(bounded260).toHaveLength(DEFAULT_MAX_SUBAGENT_ITEMS + 1);
    expect(bounded260[0]?.item.id).toBe("step:0");
    expect(bounded260[1]?.item).toMatchObject({
      type: "notification",
      id: "sub-260:truncated",
      level: "info",
    });
    expect(bounded260[1]?.item.type === "notification" ? bounded260[1].item.message : "").toMatch(/Omitted 60 earlier entries/i);
    expect(bounded260[2]?.item.id).toBe("step:61");
    expect(bounded260.at(-1)?.item).toEqual({ id: "step:259", type: "assistant_message", text: conclusion });

    // 2. maxItems = 1 preserves the final conclusion with leading omission notice.
    const maxOne = selectBoundedChildRows(rows260.slice(0, 5), "sub-one", 1, DEFAULT_MAX_SUBAGENT_BYTES);
    expect(maxOne.map((r) => r.item.id)).toEqual(["sub-one:truncated", "step:4"]);

    // 3. maxItems = 2 preserves head + middle notice + final conclusion.
    const maxTwo = selectBoundedChildRows(rows260.slice(0, 5), "sub-two", 2, DEFAULT_MAX_SUBAGENT_BYTES);
    expect(maxTwo.map((r) => r.item.id)).toEqual(["step:0", "sub-two:truncated", "step:4"]);

    // 4. Huge task prompt capped to <= 25% of maxBytes so final conclusion gets >= 75% verbatim while middle overflows.
    const maxBytes = 2048;
    const hugeHead = [
      { item: { id: "h:0", type: "user_message" as const, text: "P".repeat(3000) } },
      { item: { id: "h:1", type: "assistant_message" as const, text: "M".repeat(900) } },
      { item: { id: "h:2", type: "assistant_message" as const, text: `CONCLUSION:${"Z".repeat(900)}` } },
    ];
    const boundedHead = selectBoundedChildRows(hugeHead, "sub-head", 200, maxBytes);
    expect(boundedHead.map((r) => r.item.id)).toEqual(["h:0", "sub-head:truncated", "h:2"]);
    expect(boundedHead[0]?.item.type === "user_message" ? boundedHead[0].item.text : "").toContain("… [truncated]");
    expect(Buffer.byteLength(JSON.stringify(boundedHead[0]!.item), "utf8")).toBeLessThanOrEqual(Math.floor(maxBytes / 4));
    expect(boundedHead[2]?.item).toEqual(hugeHead[2]!.item);
    const contentBytes =
      Buffer.byteLength(JSON.stringify(boundedHead[0]!.item), "utf8") +
      Buffer.byteLength(JSON.stringify(boundedHead[2]!.item), "utf8");
    expect(contentBytes).toBeLessThanOrEqual(maxBytes);

    // 5. Single oversized text item (with emoji surrogate pairs) truncates UTF-8-safely and never yields empty timeline.
    const singleOversizedText = [{ item: { id: "big:txt", type: "assistant_message" as const, text: "🚀".repeat(500) } }];
    const boundedSingleText = selectBoundedChildRows(singleOversizedText, "sub-big-txt", 200, 512);
    expect(boundedSingleText).toHaveLength(2);
    expect(boundedSingleText[0]?.item.id).toBe("sub-big-txt:truncated");
    const lastTextItem = boundedSingleText[1]!.item;
    expect(lastTextItem.type).toBe("assistant_message");
    if (lastTextItem.type === "assistant_message") {
      expect(lastTextItem.text).toContain("… [truncated]");
      // Verify no broken surrogate half (UTF-8 round-trip preserves string identically).
      expect(Buffer.from(lastTextItem.text, "utf8").toString("utf8")).toBe(lastTextItem.text);
      expect(Buffer.byteLength(JSON.stringify(lastTextItem), "utf8")).toBeLessThanOrEqual(512);
    }

    // 6. Single oversized tool_call item condenses into an info notification within budget.
    const singleOversizedTool = [
      {
        item: {
          id: "big:tool",
          type: "tool_call" as const,
          callId: "c-big",
          name: "Bash",
          detail: { type: "shell" as const, command: "cat huge", output: "O".repeat(4000) },
          status: "completed" as const,
          error: null,
        },
      },
    ];
    const boundedSingleTool = selectBoundedChildRows(singleOversizedTool, "sub-big-tool", 200, 512);
    expect(boundedSingleTool).toHaveLength(2);
    expect(boundedSingleTool[1]?.item).toMatchObject({ type: "notification", id: "big:tool:oversized", level: "info" });
    expect(Buffer.byteLength(JSON.stringify(boundedSingleTool[1]!.item), "utf8")).toBeLessThanOrEqual(512);
  });

  it("retains the most recent 32 subagents in chronological parent-before-child order and keeps deterministic IDs on reopen", async () => {
    const totalSpawns = 35;
    const spawns: ParentSubagentSpawn[] = Array.from({ length: totalSpawns }, (_, i) => ({
      toolCallId: `tu-${String(i + 1).padStart(2, "0")}`,
      timelineItemId: `p:t:${i + 1}`,
      parentOutcome: "completed" as const,
    }));
    const parentSnapshot = makeSnapshot({
      items: spawns.map((s) => ({
        id: s.timelineItemId,
        type: "tool_call" as const,
        callId: s.toolCallId,
        name: "Agent",
        detail: { type: "sub_agent" as const, log: "" },
        status: "completed" as const,
        error: null,
      })),
      chainIds: spawns.map((s) => s.timelineItemId),
      chainHead: spawns.at(-1)!.timelineItemId,
      subagentSpawns: spawns,
    });
    const openedPaths: string[] = [];
    const childSnap = makeSnapshot({
      items: [{ id: "c:1", type: "assistant_message", text: "done" }],
      chainIds: ["c:1"],
      chainHead: "c:1",
      lastTurnEnd: "completed",
    });
    const base = makeFakeAdapter();
    const adapter = {
      ...base,
      openTranscript: () => makeMemoryReader(parentSnapshot),
      subagents: {
        supportsNesting: false,
        discover: async () =>
          spawns.map((s) => ({
            canonicalId: s.toolCallId,
            parentCanonicalId: null,
            toolCallId: s.toolCallId,
            parentTimelineItemId: s.timelineItemId,
            locator: { path: `memory://${s.toolCallId}`, nativeSessionKey: s.toolCallId },
          })),
        openSubagentTranscript: (locator: TranscriptLocator) => {
          openedPaths.push(locator.path);
          return makeMemoryReader(childSnap);
        },
        childTurnState: () => "completed" as const,
      },
    };

    const backend = makeMockBackendClient([makeAgent()]);
    const provider = createMuxProvider(adapter, async () => "/tmp/fake.sock", { createClient: async () => backend.client });
    const conn = await provider.connect({ versions: [1], capabilities: [...capabilitiesFor(adapter)] });
    const events: ProviderEvent[] = [];
    conn.onEvent((ev) => events.push(ev));
    try {
      const binding = bindingOf(makeAgent(), adapter);
      await conn.send({
        type: "session.open",
        requestId: "cap35-1",
        sessionId: "main-cap35",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "main-cap35"));

      const expectedIds = spawns.slice(3).map((s) => s.toolCallId);
      const firstOpened = events
        .filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId !== "main-cap35")
        .map((e) => e.sessionId);
      expect(firstOpened).toEqual(expectedIds);
      // Earliest 3 omitted subagent transcripts were never opened/read.
      expect(openedPaths).not.toContain("memory://tu-01");
      expect(openedPaths).not.toContain("memory://tu-02");
      expect(openedPaths).not.toContain("memory://tu-03");

      // Reopen produces the exact same deterministic IDs in the exact same chronological order.
      await conn.send({ type: "session.close", requestId: "cap35-close", sessionId: "main-cap35" });
      await waitFor(() => events.some((e) => e.type === "request.completed" && e.requestId === "cap35-close"));
      events.length = 0;

      await conn.send({
        type: "session.open",
        requestId: "cap35-2",
        sessionId: "main-cap35",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "main-cap35"));
      const secondOpened = events
        .filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId !== "main-cap35")
        .map((e) => e.sessionId);
      expect(secondOpened).toEqual(expectedIds);
    } finally {
      await conn.close();
    }

    // Nested cap check: parent-before-child ordering preserved while selecting newest subtrees.
    const nestRoot = makeSnapshot({
      items: ["n:1", "n:2", "n:3"].map((id, i) => ({
        id,
        type: "tool_call" as const,
        callId: `tu-n${i + 1}`,
        name: "Agent",
        detail: { type: "sub_agent" as const, log: "" },
        status: "completed" as const,
        error: null,
      })),
      chainIds: ["n:1", "n:2", "n:3"],
      chainHead: "n:3",
      subagentSpawns: [1, 2, 3].map((i) => ({
        toolCallId: `tu-n${i}`,
        timelineItemId: `n:${i}`,
        parentOutcome: "completed" as const,
      })),
    });
    const n2Snap = makeSnapshot({
      items: ["n2:a", "n2:b"].map((id, i) => ({
        id,
        type: "tool_call" as const,
        callId: `tu-n2-${i + 1}`,
        name: "Agent",
        detail: { type: "sub_agent" as const, log: "" },
        status: "completed" as const,
        error: null,
      })),
      chainIds: ["n2:a", "n2:b"],
      chainHead: "n2:b",
      lastTurnEnd: "completed",
      subagentSpawns: [
        { toolCallId: "tu-n2-1", timelineItemId: "n2:a", parentOutcome: "completed" },
        { toolCallId: "tu-n2-2", timelineItemId: "n2:b", parentOutcome: "completed" },
      ],
    });
    const nestAdapter = buildFakeSubagentAdapter({
      parentSnapshot: nestRoot,
      supportsNesting: true,
      discover: async (ctx) => {
        if (ctx.parentCanonicalId === null) {
          return [1, 2, 3].map((i) => ({
            canonicalId: `tu-n${i}`,
            parentCanonicalId: null,
            toolCallId: `tu-n${i}`,
            parentTimelineItemId: `n:${i}`,
            locator: { path: `memory://n-${i}`, nativeSessionKey: `n-${i}` },
            childAgentId: `a-n${i}`,
          }));
        }
        if (ctx.parentCanonicalId === "tu-n2") {
          return [
            { canonicalId: "tu-n2-1", parentCanonicalId: "tu-n2", toolCallId: "tu-n2-1", parentTimelineItemId: "n2:a", locator: { path: "memory://n-2-1", nativeSessionKey: "n-2-1" } },
            { canonicalId: "tu-n2-2", parentCanonicalId: "tu-n2", toolCallId: "tu-n2-2", parentTimelineItemId: "n2:b", locator: { path: "memory://n-2-2", nativeSessionKey: "n-2-2" } },
          ];
        }
        return [];
      },
      childSnapshots: new Map([
        ["memory://n-1", childSnap],
        ["memory://n-2", n2Snap],
        ["memory://n-3", childSnap],
        ["memory://n-2-1", childSnap],
        ["memory://n-2-2", childSnap],
      ]),
    });
    const nestEvents: ProviderEvent[] = [];
    const nestSession = new MuxHarnessSession("nest-cap", bindingOf(makeAgent(), nestAdapter), {
      adapter: nestAdapter,
      subsessionMaxCount: 3,
      listAgents: async () => [makeAgent()],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => nestEvents.push(ev),
    });
    try {
      await nestSession.open(sessionConfig, "replay");
      const openedIds = nestEvents
        .filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId !== "nest-cap")
        .map((e) => e.sessionId);
      // Keeps newest subtrees (tu-n3, tu-n2 + its newest child tu-n2-2), emitted parent-before-child & chronologically!
      expect(openedIds).toEqual(["tu-n2", "tu-n2-2", "tu-n3"]);
    } finally {
      nestSession.close();
    }
  });

  it("enforces option B nesting capability constraint: only session.subsession when parent/nestable, else [], never write capabilities", async () => {
    const rootSnap = makeSnapshot({
      items: [
        { id: "r:t1", type: "tool_call", callId: "tu-d1", name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
        { id: "r:t2", type: "tool_call", callId: "tu-leaf", name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
      ],
      chainIds: ["r:t1", "r:t2"],
      chainHead: "r:t2",
      subagentSpawns: [
        { toolCallId: "tu-d1", timelineItemId: "r:t1", parentOutcome: "completed" },
        { toolCallId: "tu-leaf", timelineItemId: "r:t2", parentOutcome: "completed" },
      ],
    });
    const d1Snap = makeSnapshot({
      items: [
        { id: "d1:t1", type: "tool_call", callId: "tu-d2", name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
      ],
      chainIds: ["d1:t1"],
      chainHead: "d1:t1",
      lastTurnEnd: "completed",
      subagentSpawns: [{ toolCallId: "tu-d2", timelineItemId: "d1:t1", parentOutcome: "completed" }],
    });
    const leafSnap = makeSnapshot({
      items: [{ id: "leaf:a1", type: "assistant_message", text: "leaf" }],
      chainIds: ["leaf:a1"],
      chainHead: "leaf:a1",
      lastTurnEnd: "completed",
    });

    const adapter = buildFakeSubagentAdapter({
      parentSnapshot: rootSnap,
      supportsNesting: true,
      discover: async (ctx): Promise<readonly DiscoveredSubagent[]> => {
        if (ctx.parentCanonicalId === null) {
          return [
            { canonicalId: "tu-d1", parentCanonicalId: null, toolCallId: "tu-d1", parentTimelineItemId: "r:t1", locator: { path: "memory://d1", nativeSessionKey: "d1" }, childAgentId: "a1" },
            { canonicalId: "tu-leaf", parentCanonicalId: null, toolCallId: "tu-leaf", parentTimelineItemId: "r:t2", locator: { path: "memory://leaf", nativeSessionKey: "leaf" }, childAgentId: "a2" },
          ];
        }
        if (ctx.parentCanonicalId === "tu-d1") {
          return [
            { canonicalId: "tu-d2", parentCanonicalId: "tu-d1", toolCallId: "tu-d2", parentTimelineItemId: "d1:t1", locator: { path: "memory://d2", nativeSessionKey: "d2" }, childAgentId: "a3" },
          ];
        }
        return [];
      },
      childSnapshots: new Map([
        ["memory://d1", d1Snap],
        ["memory://leaf", leafSnap],
        ["memory://d2", leafSnap],
      ]),
    });

    const events: ProviderEvent[] = [];
    const agent = makeAgent();
    const session = new MuxHarnessSession("nest-main", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.open(sessionConfig, "replay");
      const openedById = new Map(
        events
          .filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened")
          .map((e) => [e.sessionId, e]),
      );
      expect(openedById.get("tu-d1")?.capabilities).toEqual(["session.subsession"]);
      expect(openedById.get("tu-d1")?.parentSessionId).toBe("nest-main");
      expect(openedById.get("tu-d2")?.capabilities).toEqual([]);
      expect(openedById.get("tu-d2")?.parentSessionId).toBe("tu-d1");
      expect(openedById.get("tu-leaf")?.capabilities).toEqual([]);

      // Strict invariant: NO subsession ever advertises anything other than optional "session.subsession".
      for (const [id, ev] of openedById) {
        if (id === "nest-main") continue;
        for (const cap of ev.capabilities) {
          expect(cap).toBe("session.subsession");
        }
      }

      // Depth-1's own tool_call item must link to depth-2's childSessionId.
      const d1ToolItem = events.find(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" && e.sessionId === "tu-d1" && e.item.id === "d1:t1",
      );
      expect(d1ToolItem?.item.type === "tool_call" && d1ToolItem.item.detail.type === "sub_agent" ? d1ToolItem.item.detail.childSessionId : null).toBe("tu-d2");
    } finally {
      session.close();
    }
  });

  it("cancels unsettled running subsessions before session.closed in both close orders without duplicating settled turns (P2-1)", async () => {
    const parentSnapshot = makeSnapshot({
      items: [
        { id: "p:run", type: "tool_call", callId: "tu-running", name: "Agent", detail: { type: "sub_agent", log: "" }, status: "running", error: null },
        { id: "p:done", type: "tool_call", callId: "tu-done", name: "Agent", detail: { type: "sub_agent", log: "ok" }, status: "completed", error: null },
      ],
      chainIds: ["p:run", "p:done"],
      chainHead: "p:done",
      subagentSpawns: [
        { toolCallId: "tu-running", timelineItemId: "p:run", parentOutcome: null },
        { toolCallId: "tu-done", timelineItemId: "p:done", parentOutcome: "completed" },
      ],
    });
    const runningSnap = makeSnapshot({
      items: [{ id: "r:1", type: "user_message", text: "still running" }],
      chainIds: ["r:1"],
      chainHead: "r:1",
      turnState: "working",
    });
    const doneSnap = makeSnapshot({
      items: [{ id: "d:1", type: "assistant_message", text: "already finished" }],
      chainIds: ["d:1"],
      chainHead: "d:1",
      lastTurnEnd: "completed",
    });
    const adapter = buildFakeSubagentAdapter({
      parentSnapshot,
      discover: async () => [
        { canonicalId: "tu-running", parentCanonicalId: null, toolCallId: "tu-running", parentTimelineItemId: "p:run", locator: { path: "memory://run", nativeSessionKey: "run" } },
        { canonicalId: "tu-done", parentCanonicalId: null, toolCallId: "tu-done", parentTimelineItemId: "p:done", locator: { path: "memory://done", nativeSessionKey: "done" } },
      ],
      childSnapshots: new Map([
        ["memory://run", runningSnap],
        ["memory://done", doneSnap],
      ]),
    });

    // Order A: Child closed BEFORE parent (Paseo's clearBinding() close order via provider session.close on child).
    const backendA = makeMockBackendClient([makeAgent()]);
    const providerA = createMuxProvider(adapter, async () => "/tmp/fake-a.sock", { createClient: async () => backendA.client });
    const connA = await providerA.connect({ versions: [1], capabilities: [...capabilitiesFor(adapter)] });
    const eventsA: ProviderEvent[] = [];
    connA.onEvent((ev) => eventsA.push(ev));
    try {
      const binding = bindingOf(makeAgent(), adapter);
      await connA.send({
        type: "session.open",
        requestId: "open-a",
        sessionId: "main-a",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => eventsA.some((e) => e.type === "session.ready" && e.sessionId === "main-a"));
      eventsA.length = 0;

      // Close running child first, then already-settled child, then parent.
      await connA.send({ type: "session.close", requestId: "close-run", sessionId: "tu-running" });
      await connA.send({ type: "session.close", requestId: "close-done", sessionId: "tu-done" });
      await connA.send({ type: "session.close", requestId: "close-main", sessionId: "main-a" });
      await waitFor(() => eventsA.some((e) => e.type === "request.completed" && e.requestId === "close-main"));

      const cancelIdx = eventsA.findIndex((e) => e.type === "session.turn" && e.sessionId === "tu-running" && e.state === "canceled");
      const closedIdx = eventsA.findIndex((e) => e.type === "session.closed" && e.sessionId === "tu-running");
      expect(cancelIdx).toBeGreaterThan(-1);
      expect(closedIdx).toBeGreaterThan(cancelIdx);
      expect(eventsA.some((e) => e.type === "session.turn" && e.sessionId === "tu-running" && e.state === "completed")).toBe(false);

      // Already-settled child emits session.closed with NO duplicate session.turn.
      expect(eventsA.filter((e) => e.type === "session.turn" && e.sessionId === "tu-done")).toEqual([]);
      expect(eventsA).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-done" }));
      for (const ev of eventsA) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      await connA.close();
    }

    // Order B1: Parent closed BEFORE child via provider session.close on parent.
    const backendB = makeMockBackendClient([makeAgent()]);
    const providerB = createMuxProvider(adapter, async () => "/tmp/fake-b.sock", { createClient: async () => backendB.client });
    const connB = await providerB.connect({ versions: [1], capabilities: [...capabilitiesFor(adapter)] });
    const eventsB: ProviderEvent[] = [];
    connB.onEvent((ev) => eventsB.push(ev));
    try {
      const binding = bindingOf(makeAgent(), adapter);
      await connB.send({
        type: "session.open",
        requestId: "open-b",
        sessionId: "main-b",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await waitFor(() => eventsB.some((e) => e.type === "session.ready" && e.sessionId === "main-b"));
      eventsB.length = 0;

      await connB.send({ type: "session.close", requestId: "close-parent-first", sessionId: "main-b" });
      await waitFor(() => eventsB.some((e) => e.type === "request.completed" && e.requestId === "close-parent-first"));

      const cancelIdx = eventsB.findIndex((e) => e.type === "session.turn" && e.sessionId === "tu-running" && e.state === "canceled");
      const childClosedIdx = eventsB.findIndex((e) => e.type === "session.closed" && e.sessionId === "tu-running");
      const parentClosedIdx = eventsB.findIndex((e) => e.type === "session.closed" && e.sessionId === "main-b");
      expect(cancelIdx).toBeGreaterThan(-1);
      expect(childClosedIdx).toBeGreaterThan(cancelIdx);
      expect(parentClosedIdx).toBeGreaterThan(childClosedIdx);
      expect(eventsB.filter((e) => e.type === "session.turn" && e.sessionId === "tu-done")).toEqual([]);
      expect(eventsB).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-done" }));
      for (const ev of eventsB) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      await connB.close();
    }

    // Order B2: Direct MuxHarnessSession.close() genuinely delivers child cancel + closed via deps.emit before aborting!
    const directEvents: ProviderEvent[] = [];
    const directAgent = makeAgent();
    const directSession = new MuxHarnessSession("direct-close", bindingOf(directAgent, adapter), {
      adapter,
      listAgents: async () => [directAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => directEvents.push(ev),
    });
    await directSession.open(sessionConfig, "replay");
    directEvents.length = 0;
    directSession.close();
    expect(directSession.isAborted).toBe(true);
    const directCancelIdx = directEvents.findIndex((e) => e.type === "session.turn" && e.sessionId === "tu-running" && e.state === "canceled");
    const directClosedIdx = directEvents.findIndex((e) => e.type === "session.closed" && e.sessionId === "tu-running");
    expect(directCancelIdx).toBeGreaterThan(-1);
    expect(directClosedIdx).toBeGreaterThan(directCancelIdx);
    expect(directEvents.filter((e) => e.type === "session.turn" && e.sessionId === "tu-done")).toEqual([]);
    expect(directEvents).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-done" }));
    for (const ev of directEvents) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
  });

  it("settles running subsessions once parent transcript records explicit terminal outcomes without false or duplicate turns (P2-2)", async () => {
    const makeParentSnap = (
      outcomes: Record<"tu-comp" | "tu-fail" | "tu-canc" | "tu-still", "completed" | "failed" | "canceled" | null>,
      extraItemId?: string,
    ): TranscriptSnapshot => {
      const spawns: ParentSubagentSpawn[] = (["tu-comp", "tu-fail", "tu-canc", "tu-still"] as const).map((id) => ({
        toolCallId: id,
        timelineItemId: `p:${id}`,
        parentOutcome: outcomes[id],
      }));
      const items = [
        ...spawns.map((s) => ({
          id: s.timelineItemId,
          type: "tool_call" as const,
          callId: s.toolCallId,
          name: "Agent",
          detail: { type: "sub_agent" as const, log: "" },
          status: (s.parentOutcome ?? "running") as "running" | "completed" | "failed" | "canceled",
          error: null,
        })),
        ...(extraItemId ? [{ id: extraItemId, type: "assistant_message" as const, text: `update ${extraItemId}` }] : []),
      ];
      return makeSnapshot({
        items,
        chainIds: items.map((i) => i.id),
        chainHead: items.at(-1)!.id,
        subagentSpawns: spawns,
      });
    };

    let currentParent: TranscriptSnapshot | Error = makeParentSnap({
      "tu-comp": null,
      "tu-fail": null,
      "tu-canc": null,
      "tu-still": null,
    });
    const runningChildSnap = makeSnapshot({
      items: [{ id: "c:u1", type: "user_message", text: "working..." }],
      chainIds: ["c:u1"],
      chainHead: "c:u1",
      turnState: "working",
    });
    const base = makeFakeAdapter();
    const adapter = {
      ...base,
      openTranscript: (): TranscriptReader => ({
        async snapshot() {
          if (currentParent instanceof Error) throw currentParent;
          return currentParent;
        },
        subscribe: () => () => {},
        close() {},
      }),
      subagents: {
        supportsNesting: false,
        discover: async () =>
          (["tu-comp", "tu-fail", "tu-canc", "tu-still"] as const).map((id) => ({
            canonicalId: id,
            parentCanonicalId: null,
            toolCallId: id,
            parentTimelineItemId: `p:${id}`,
            locator: { path: `memory://${id}`, nativeSessionKey: id },
          })),
        openSubagentTranscript: () => makeMemoryReader(runningChildSnap),
        childTurnState: ({ parentSpawn }: { parentSpawn?: ParentSubagentSpawn }) => parentSpawn?.parentOutcome ?? ("running" as const),
      },
    };

    const events: ProviderEvent[] = [];
    const agent = makeAgent();
    const session = new MuxHarnessSession("p22-parent", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.open(sessionConfig, "replay");
      // All 4 opened in running state (`started`).
      for (const id of ["tu-comp", "tu-fail", "tu-canc", "tu-still"]) {
        expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: id, state: "started" }));
      }
      events.length = 0;

      // 1. Parent update still has parentOutcome === null for all -> ZERO terminal turns emitted.
      currentParent = makeParentSnap({ "tu-comp": null, "tu-fail": null, "tu-canc": null, "tu-still": null }, "p:tick-1");
      await session.live.reconcile();
      expect(events.filter((e) => e.type === "session.turn" && e.sessionId !== "p22-parent")).toEqual([]);

      // 2. Transient parent transcript read failure -> ZERO terminal turns emitted (unknown != finished).
      currentParent = new Error("ENOENT transient");
      await session.live.reconcile();
      expect(events.filter((e) => e.type === "session.turn" && e.sessionId !== "p22-parent")).toEqual([]);

      // 3. Explicit parent outcomes arrive for 3 children while tu-still stays null.
      currentParent = makeParentSnap(
        { "tu-comp": "completed", "tu-fail": "failed", "tu-canc": "canceled", "tu-still": null },
        "p:tick-2",
      );
      await session.live.reconcile();
      await waitFor(() => events.filter((e) => e.type === "session.turn" && e.sessionId !== "p22-parent").length >= 3);

      const childTurns = events.filter(
        (e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn" && e.sessionId !== "p22-parent",
      );
      expect(childTurns).toHaveLength(3);
      expect(childTurns.map((e) => [e.sessionId, e.state] as const).sort(([a], [b]) => a.localeCompare(b))).toEqual([
        ["tu-canc", "canceled"],
        ["tu-comp", "completed"],
        ["tu-fail", "failed"],
      ]);
      expect(childTurns.some((e) => e.sessionId === "tu-still")).toBe(false);

      // 4. Subsequent parent snapshot must NOT emit duplicate terminal turns for already-settled children.
      events.length = 0;
      currentParent = makeParentSnap(
        { "tu-comp": "completed", "tu-fail": "failed", "tu-canc": "canceled", "tu-still": null },
        "p:tick-3",
      );
      await session.live.reconcile();
      expect(events.filter((e) => e.type === "session.turn" && e.sessionId !== "p22-parent")).toEqual([]);

      // 5. Closing chat cancels ONLY tu-still; settled children emit session.closed with NO duplicate turn.
      session.close();
      const closeChildTurns = events.filter(
        (e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn" && e.sessionId !== "p22-parent",
      );
      expect(closeChildTurns.map((e) => [e.sessionId, e.state])).toEqual([["tu-still", "canceled"]]);
      for (const id of ["tu-comp", "tu-fail", "tu-canc", "tu-still"]) {
        expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: id }));
      }
      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      session.close();
    }
  });

  it("isolates replay outcomes and omits ambiguous shared-card childSessionId when multiple spawns share one toolCallId", async () => {
    const sharedToolCallId = "call-multi-replay";
    const spawns: ParentSubagentSpawn[] = [
      {
        toolCallId: sharedToolCallId,
        timelineItemId: "p:multi",
        linkedChildId: "child-a",
        title: "Worker A",
        parentOutcome: "canceled",
      },
      {
        toolCallId: sharedToolCallId,
        timelineItemId: "p:multi",
        linkedChildId: "child-b",
        title: "Worker B",
        parentOutcome: null,
      },
      // Distinct timelineItemIds sharing one toolCallId should still link 1:1.
      {
        toolCallId: "call-per-card",
        timelineItemId: "p:card-1",
        linkedChildId: "card-child-1",
        parentOutcome: "completed",
      },
      {
        toolCallId: "call-per-card",
        timelineItemId: "p:card-2",
        linkedChildId: "card-child-2",
        parentOutcome: "failed",
      },
    ];
    const parentSnapshot = makeSnapshot({
      items: [
        { id: "p:multi", type: "tool_call", callId: sharedToolCallId, name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
        { id: "p:card-1", type: "tool_call", callId: "call-per-card", name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
        { id: "p:card-2", type: "tool_call", callId: "call-per-card", name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
      ],
      chainIds: ["p:multi", "p:card-1", "p:card-2"],
      chainHead: "p:card-2",
      subagentSpawns: spawns,
    });
    const workingChild = makeSnapshot({
      items: [{ id: "w:1", type: "user_message", text: "working" }],
      chainIds: ["w:1"],
      chainHead: "w:1",
      turnState: "working",
    });
    const adapter = buildFakeSubagentAdapter({
      parentSnapshot,
      discover: async () =>
        spawns.map((s) => ({
          canonicalId: s.linkedChildId!,
          parentCanonicalId: null,
          toolCallId: s.toolCallId,
          parentTimelineItemId: s.timelineItemId,
          locator: { path: `memory://${s.linkedChildId}`, nativeSessionKey: s.linkedChildId! },
          childAgentId: s.linkedChildId,
        })),
      childSnapshots: new Map(spawns.map((s) => [`memory://${s.linkedChildId}`, workingChild])),
      childTurnState: ({ parentSpawn }) => parentSpawn?.parentOutcome ?? "running",
    });

    const events: ProviderEvent[] = [];
    const agent = makeAgent();
    const session = new MuxHarnessSession("multi-replay", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.open(sessionConfig, "replay");

      // Both siblings sharing call-multi-replay opened with their own sessionIds and exact per-sibling outcomes.
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "child-a", state: "canceled" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "child-b", state: "started" }));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "child-b" && e.state === "canceled")).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "card-child-1", state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "card-child-2", state: "failed" }));

      // Shared timeline card omits ambiguous childSessionId; distinct cards keep 1:1 links.
      const parentTool = (id: string) =>
        events.findLast(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" && e.sessionId === "multi-replay" && e.item.id === id,
        );
      const multiCard = parentTool("p:multi");
      expect(multiCard?.item.type === "tool_call" && multiCard.item.detail.type === "sub_agent" ? multiCard.item.detail.childSessionId : "bad").toBeUndefined();
      const card1 = parentTool("p:card-1");
      expect(card1?.item.type === "tool_call" && card1.item.detail.type === "sub_agent" ? card1.item.detail.childSessionId : null).toBe("card-child-1");
      const card2 = parentTool("p:card-2");
      expect(card2?.item.type === "tool_call" && card2.item.detail.type === "sub_agent" ? card2.item.detail.childSessionId : null).toBe("card-child-2");
      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      session.close();
    }
  });

  it("isolates live sibling kills/outcomes and clears shared-card childSessionId once a second sibling is admitted", async () => {
    const sharedToolCallId = "call-multi-live";
    const makeParentSnap = (outcomes: Record<"sib-a" | "sib-b", "completed" | "failed" | "canceled" | null>, tick: string): TranscriptSnapshot => {
      const spawns: ParentSubagentSpawn[] = (["sib-a", "sib-b"] as const).map((childId) => ({
        toolCallId: sharedToolCallId,
        timelineItemId: "p:live-multi",
        linkedChildId: childId,
        parentOutcome: outcomes[childId],
      }));
      return makeSnapshot({
        items: [
          { id: "p:live-multi", type: "tool_call", callId: sharedToolCallId, name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
          { id: `p:${tick}`, type: "assistant_message", text: tick },
        ],
        chainIds: ["p:live-multi", `p:${tick}`],
        chainHead: `p:${tick}`,
        subagentSpawns: spawns,
      });
    };

    let currentParent = makeParentSnap({ "sib-a": null, "sib-b": null }, "t0");
    let visibleChildren: Array<"sib-a" | "sib-b"> = ["sib-a"];
    const watch = { notify: null as (() => void) | null };
    const childSnaps = new Map<string, TranscriptSnapshot>([
      ["sib-a", makeSnapshot({ items: [{ id: "a:1", type: "user_message", text: "go a" }], chainIds: ["a:1"], chainHead: "a:1", turnState: "working" })],
      ["sib-b", makeSnapshot({ items: [{ id: "b:1", type: "user_message", text: "go b" }], chainIds: ["b:1"], chainHead: "b:1", turnState: "working" })],
    ]);
    const childListeners = new Map<string, Set<() => void>>();

    const base = makeFakeAdapter();
    const adapter = {
      ...base,
      openTranscript: (): TranscriptReader => ({
        async snapshot() { return currentParent; },
        subscribe: () => () => {},
        close() {},
      }),
      subagents: {
        supportsNesting: false,
        discover: async () =>
          visibleChildren.map((childId) => ({
            canonicalId: childId,
            parentCanonicalId: null,
            toolCallId: sharedToolCallId,
            parentTimelineItemId: "p:live-multi",
            locator: { path: `memory://${childId}`, nativeSessionKey: childId },
            childAgentId: childId,
          })),
        openSubagentTranscript: (locator: TranscriptLocator): TranscriptReader => {
          const childId = locator.nativeSessionKey;
          return {
            async snapshot() { return childSnaps.get(childId)!; },
            subscribe: (cb) => {
              let set = childListeners.get(childId);
              if (!set) { set = new Set(); childListeners.set(childId, set); }
              set.add(cb);
              return () => { set?.delete(cb); };
            },
            close() {},
          };
        },
        childTurnState: ({ childSnapshot, parentSpawn }: { childSnapshot: TranscriptSnapshot; parentSpawn?: ParentSubagentSpawn }) => {
          if (parentSpawn?.parentOutcome) return parentSpawn.parentOutcome;
          if (childSnapshot.turnState === "idle" && childSnapshot.lastTurnEnd === "completed") return "completed";
          return "running" as const;
        },
        watchForNewSubagents: ({ onChange }: { onChange: () => void }) => {
          watch.notify = onChange;
          return () => { watch.notify = null; };
        },
      },
    };

    const events: ProviderEvent[] = [];
    const agent = makeAgent();
    const session = new MuxHarnessSession("multi-live", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.open(sessionConfig, "replay");
      // Only sib-a exists initially -> card links unambiguously to sib-a.
      const cardAfterA = events.findLast(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" && e.sessionId === "multi-live" && e.item.id === "p:live-multi",
      );
      expect(cardAfterA?.item.type === "tool_call" && cardAfterA.item.detail.type === "sub_agent" ? cardAfterA.item.detail.childSessionId : null).toBe("sib-a");

      // sib-b appears live -> shared card clears ambiguous childSessionId.
      visibleChildren = ["sib-a", "sib-b"];
      watch.notify?.();
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "sib-b"));
      const cardAfterB = events.findLast(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" && e.sessionId === "multi-live" && e.item.id === "p:live-multi",
      );
      expect(cardAfterB?.item.type === "tool_call" && cardAfterB.item.detail.type === "sub_agent" ? cardAfterB.item.detail.childSessionId : "bad").toBeUndefined();

      events.length = 0;

      // Kill ONLY sib-b in parent transcript; sib-a remains running even as sib-a emits new rows!
      currentParent = makeParentSnap({ "sib-a": null, "sib-b": "canceled" }, "t1");
      await session.live.reconcile();
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "sib-b" && e.state === "canceled"));

      // Trigger a live read on sib-a: parentSpawnFor(sib-a) MUST resolve sib-a (null), NOT sib-b (canceled).
      childSnaps.set("sib-a", makeSnapshot({
        items: [
          { id: "a:1", type: "user_message", text: "go a" },
          { id: "a:2", type: "assistant_message", text: "still alive" },
        ],
        chainIds: ["a:1", "a:2"],
        chainHead: "a:2",
        turnState: "working",
      }));
      for (const cb of childListeners.get("sib-a") ?? []) cb();
      await waitFor(() => events.some((e) => e.type === "timeline.item" && e.sessionId === "sib-a" && e.item.id === "a:2"));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "sib-a" && e.state === "canceled")).toBe(false);

      // Now sib-a completes on its own transcript -> settles as completed without affecting sib-b.
      childSnaps.set("sib-a", makeSnapshot({
        items: [
          { id: "a:1", type: "user_message", text: "go a" },
          { id: "a:2", type: "assistant_message", text: "still alive" },
          { id: "a:3", type: "assistant_message", text: "done a" },
        ],
        chainIds: ["a:1", "a:2", "a:3"],
        chainHead: "a:3",
        turnState: "idle",
        lastTurnEnd: "completed",
      }));
      for (const cb of childListeners.get("sib-a") ?? []) cb();
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === "sib-a" && e.state === "completed"));
      expect(events.filter((e) => e.type === "session.turn" && e.sessionId === "sib-b")).toHaveLength(1);
    } finally {
      session.close();
    }
  });

  it("isolates childless and dismissed tracking per sibling when multiple spawns share one toolCallId", async () => {
    const sharedToolCallId = "call-partial-siblings";
    const spawns: ParentSubagentSpawn[] = [
      { toolCallId: sharedToolCallId, timelineItemId: "p:part", linkedChildId: "sib-missing", parentOutcome: "canceled" },
      { toolCallId: sharedToolCallId, timelineItemId: "p:part", linkedChildId: "sib-late", parentOutcome: null },
      { toolCallId: sharedToolCallId, timelineItemId: "p:part", linkedChildId: "sib-third", parentOutcome: null },
    ];
    let currentParent = makeSnapshot({
      items: [{ id: "p:part", type: "tool_call", callId: sharedToolCallId, name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null }],
      chainIds: ["p:part"],
      chainHead: "p:part",
      subagentSpawns: spawns.slice(0, 2),
    });
    let visibleIds: string[] = [];
    let watchActive = false;
    const watch = { notify: null as (() => void) | null };
    const doneChild = makeSnapshot({
      items: [{ id: "c:1", type: "assistant_message", text: "ok" }],
      chainIds: ["c:1"],
      chainHead: "c:1",
      turnState: "idle",
      lastTurnEnd: "completed",
    });

    const base = makeFakeAdapter();
    const adapter = {
      ...base,
      openTranscript: (): TranscriptReader => ({
        async snapshot() { return currentParent; },
        subscribe: () => () => {},
        close() {},
      }),
      subagents: {
        supportsNesting: false,
        discover: async () =>
          visibleIds.map((id) => ({
            canonicalId: id,
            parentCanonicalId: null,
            toolCallId: sharedToolCallId,
            parentTimelineItemId: "p:part",
            locator: { path: `memory://${id}`, nativeSessionKey: id },
            childAgentId: id,
          })),
        openSubagentTranscript: () => makeMemoryReader(doneChild),
        childTurnState: ({ childSnapshot }: { childSnapshot: TranscriptSnapshot }) =>
          childSnapshot.lastTurnEnd === "completed" ? ("completed" as const) : ("running" as const),
        watchForNewSubagents: ({ onChange }: { onChange: () => void }) => {
          watchActive = true;
          watch.notify = onChange;
          return () => { watchActive = false; watch.notify = null; };
        },
      },
    };

    const registry = new SubsessionRegistry();
    const events: ProviderEvent[] = [];
    const agent = makeAgent();
    const session = new MuxHarnessSession("main-partial", bindingOf(agent, adapter), {
      adapter,
      subsessionRegistry: registry,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.open(sessionConfig, "replay");

      // Tick 1: trigger live discovery while neither sib-missing nor sib-late is on disk.
      // sib-missing has parentOutcome: "canceled" -> marked childless; sib-late has parentOutcome: null -> watcher MUST stay active!
      currentParent = makeSnapshot({
        ...currentParent,
        items: [...currentParent.items, { id: "p:tick-1", type: "assistant_message", text: "tick 1" }],
        chainIds: ["p:part", "p:tick-1"],
        chainHead: "p:tick-1",
      });
      await session.live.reconcile();
      await waitFor(() => watchActive);
      watch.notify?.();
      await new Promise((r) => setTimeout(r, 80));
      expect(watchActive).toBe(true);

      // Tick 2: sib-late appears on disk -> MUST be discovered despite sib-missing being childless under the same toolCallId!
      visibleIds = ["sib-late"];
      watch.notify?.();
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "sib-late"));
      // Once sib-late is settled and sib-missing is childless, watcher cleanly stops.
      await waitFor(() => !watchActive);

      // Tick 3: user closes sib-late (dismissed), then parent adds sib-third under the SAME toolCallId.
      expect(
        registry.handleInput({ type: "session.close", requestId: "close-late", sessionId: "sib-late" }, (ev) => events.push(ev)),
      ).toBe(true);
      events.length = 0;

      visibleIds = ["sib-late", "sib-third"];
      currentParent = makeSnapshot({
        items: [
          { id: "p:part", type: "tool_call", callId: sharedToolCallId, name: "Agent", detail: { type: "sub_agent", log: "" }, status: "completed", error: null },
          { id: "p:tick-1", type: "assistant_message", text: "tick 1" },
          { id: "p:tick-2", type: "assistant_message", text: "tick 2" },
        ],
        chainIds: ["p:part", "p:tick-1", "p:tick-2"],
        chainHead: "p:tick-2",
        subagentSpawns: spawns,
      });
      await session.live.reconcile();
      await waitFor(() => events.some((e) => e.type === "session.ready" && e.sessionId === "sib-third"));
      // Dismissed sib-late must NOT reopen, while sib-third opens and watcher stops once settled.
      expect(events.some((e) => e.type === "session.opened" && e.sessionId === "sib-late")).toBe(false);
      await waitFor(() => !watchActive);
    } finally {
      session.close();
      registry.clear();
    }
  });
});
