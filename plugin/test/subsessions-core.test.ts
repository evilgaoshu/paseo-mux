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
    expect(capabilitiesFor(codexAdapter)).not.toContain("session.subsession");
    expect(capabilitiesFor(agyAdapter)).not.toContain("session.subsession");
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
      await new Promise((r) => setTimeout(r, 40));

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
      await new Promise((r) => setTimeout(r, 40));

      // Post-close prompt must also write zero bytes.
      await conn.send({
        type: "session.prompt",
        sessionId: "toolu-sub-1",
        prompt: { clientMessageId: "cm-3", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "late" }] } },
      });
      await new Promise((r) => setTimeout(r, 30));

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
      await new Promise((r) => setTimeout(r, 30));
      const firstOpens = events.filter((e) => e.type === "session.opened" && e.sessionId !== "main-reopen");
      expect(firstOpens.map((e) => (e.type === "session.opened" ? e.sessionId : ""))).toEqual(["tu-stable"]);

      await conn.send({ type: "session.close", requestId: "r-close-1", sessionId: "main-reopen" });
      await new Promise((r) => setTimeout(r, 20));
      events.length = 0;

      await conn.send({
        type: "session.open",
        requestId: "r-open-2",
        sessionId: "main-reopen",
        config: sessionConfig,
        persistence: { version: 1, data: binding as unknown as Record<string, never> },
        history: "replay",
      });
      await new Promise((r) => setTimeout(r, 30));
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

  it("enforces subagent count cap, per-child item/byte caps with notices, and dead-parent replay cancellation", async () => {
    const spawns: ParentSubagentSpawn[] = [1, 2, 3].map((i) => ({
      toolCallId: `tu-${i}`,
      timelineItemId: `p:t:${i}`,
      parentOutcome: i === 1 ? "completed" : null,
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
      items: [1, 2, 3, 4, 5].map((n) => ({ id: `c1:${n}`, type: "assistant_message" as const, text: `msg ${n}` })),
      chainIds: ["c1:1", "c1:2", "c1:3", "c1:4", "c1:5"],
      chainHead: "c1:5",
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

    // Dead parent (listAgents returns []) -> opens readonly; child 1 completes, child 2 settles as canceled (NOT completed!), child 3 omitted by cap.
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
      expect(openedChildren.map((e) => (e.type === "session.opened" ? e.sessionId : ""))).toEqual(["tu-1", "tu-2"]);

      // Cap notice emitted on parent.
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.notice",
          sessionId: "dead-capped",
          notice: expect.objectContaining({ id: "subagent-count-capped" }),
        }),
      );

      // Child 1 truncated at 2 items + truncation notification + completed turn + closed.
      const c1Items = events.filter((e) => e.type === "timeline.item" && e.sessionId === "tu-1");
      expect(c1Items).toHaveLength(3);
      expect(c1Items[2]?.type === "timeline.item" && c1Items[2].item.id).toBe("tu-1:truncated");
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-1", state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-1" }));

      // Child 2 (no terminal evidence on dead parent) settles as canceled, NEVER completed.
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-2", state: "canceled" }));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "tu-2" && e.state === "completed")).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "tu-2" }));
    } finally {
      session.close();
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
});
