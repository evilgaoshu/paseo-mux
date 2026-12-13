import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { MuxHarnessSession } from "../server/session.js";
import { bindingOf } from "../server/binding.js";
import { BackendError } from "../server/backend/types.js";
import type { HarnessAdapter, InterruptResult } from "../server/harness/types.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

/** An adapter with its own identity-bound Stop is used instead of terminal keys. */
const config = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const agent: AgentInfo = { terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: "idle",
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
  workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
  launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 };
const sessions: MuxHarnessSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

it.each<[InterruptResult, string | null, boolean]>([
  [{ type: "stopped" }, null, true],
  [{ type: "requested" }, null, true],
  [{ type: "idle" }, null, false],
  [{ type: "rejected", message: "no companion" }, "Interrupt could not be delivered", false],
  [{ type: "uncertain", message: "no reply" }, "Interrupt could not be confirmed", true],
])("adapter Stop %o sends no keys", async (result, title, marked) => {
  const store = new FakeTranscript();
  store.set([{ id: "old-user", kind: "user", text: "old" }, { id: "old-end", kind: "assistant", text: "old answer" }]);
  const adapter = makeFakeAdapter(store, { turnEvidence: "status" });
  const interrupt = vi.fn(async () => result);
  adapter.interrupt = interrupt;
  const events: ProviderEvent[] = [];
  const methods: string[] = [];
  const current = structuredClone(agent);
  const session = new MuxHarnessSession("s", bindingOf(current, adapter), {
    adapter, listAgents: async () => [structuredClone(current)],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "pane",
        foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } };
      methods.push(method);
      return { type: "agent_prompted", agent: current };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  await session.open(config, "skip");
  await session.live.reconcile();
  await session.prompt({ clientMessageId: "p1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello" }] } });
  current.agent_status = "working";
  current.state_change_seq = 1;
  const requested = vi.spyOn(session.state.tracker, "interruptRequested");
  await session.interrupt("stop-1");

  expect(interrupt).toHaveBeenCalledTimes(1);
  expect(interrupt.mock.calls[0]).toMatchObject([{ pid: 100, ref: { kind: "id", value: "fake-session-1" }, instanceId: expect.any(String), agentKind: "fake" }, expect.any(AbortSignal)]);
  expect(methods).not.toContain("pane.send_keys");
  expect(events.filter((event) => event.type === "request.completed")).toMatchObject([{ requestId: "stop-1" }]);
  expect(events.flatMap((event) => event.type === "session.notice" && event.notice.id === "interrupt-failed" ? [event.notice.title] : []))
    .toEqual(title ? [title] : []);
  expect(requested).toHaveBeenCalledTimes(marked ? 1 : 0);
});

it("emits interrupt-unavailable when adapter Stop runs with no committed occupant", async () => {
  const store = new FakeTranscript();
  store.set([{ id: "old-user", kind: "user", text: "old" }, { id: "old-end", kind: "assistant", text: "old answer" }]);
  const adapter = makeFakeAdapter(store, { turnEvidence: "status" });
  const interrupt = vi.fn(async (): Promise<InterruptResult> => ({ type: "stopped" }));
  adapter.interrupt = interrupt;
  const events: ProviderEvent[] = [];
  const methods: string[] = [];
  const current = { ...structuredClone(agent), agent_status: "working" as const };
  const session = new MuxHarnessSession("s", bindingOf(current, adapter), {
    adapter, listAgents: async () => [structuredClone(current)],
    request: mockBackendRequest(async (method) => {
      methods.push(method);
      return { type: "pane_process_info", process_info: { pane_id: "pane", foreground_process_group_id: 100,
        tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  await session.open(config, "skip");
  await session.live.reconcile();
  // Simulate an active turn whose occupant is not committed.
  session.state.binding.occupant = undefined;
  vi.spyOn(session, "validateAgent").mockResolvedValue(structuredClone(current));
  await session.interrupt("stop-no-occupant");

  expect(interrupt).not.toHaveBeenCalled();
  expect(methods).not.toContain("pane.send_keys");
  expect(events.filter((event) => event.type === "request.completed")).toMatchObject([{ requestId: "stop-no-occupant" }]);
  expect(events.flatMap((event) => event.type === "session.notice" && event.notice.id === "interrupt-unavailable" ? [event.notice.title] : []))
    .toEqual(["Stop is not available for this agent"]);
});

describe("request.completed when session.freeze() occurs mid-interrupt (#309)", () => {
  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function setupActiveWorkingSession(opts: {
    nativeInterrupt?: boolean;
    adapterInterrupt?: HarnessAdapter["interrupt"];
    onRequest?: (method: string, params: Record<string, unknown> | undefined) => Promise<unknown> | unknown;
  } = {}) {
    const store = new FakeTranscript();
    store.set([
      { id: "old-user", kind: "user", text: "old" },
      { id: "old-end", kind: "assistant", text: "old answer" },
    ]);
    const adapter = makeFakeAdapter(store, { turnEvidence: "status" });
    if (opts.adapterInterrupt) adapter.interrupt = opts.adapterInterrupt;
    const current = structuredClone(agent);
    const events: ProviderEvent[] = [];
    const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const defaultProc = () => ({
      type: "pane_process_info",
      process_info: {
        pane_id: "pane",
        foreground_process_group_id: 100,
        tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 100, name: "fake" }],
      },
    });
    let intercepting = false;
    const session = new MuxHarnessSession("s-freeze", bindingOf(current, adapter), {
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
        if (intercepting) {
          requests.push({ method, params });
          if (opts.onRequest) return opts.onRequest(method, params);
        }
        if (method === "pane.process_info") return defaultProc();
        if (method === "agent.prompt") return { type: "agent_prompted", agent: current };
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    await session.open(config, "skip");
    await session.live.reconcile();
    await session.prompt({
      clientMessageId: "p1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hello" }] },
    });
    current.agent_status = "working";
    current.state_change_seq = 1;
    await session.live.reconcile();
    events.length = 0;
    requests.length = 0;
    intercepting = true;
    return { session, events, requests, defaultProc };
  }

  it.each<[string, InterruptResult]>([
    ["stopped", { type: "stopped" }],
    ["fallback", { type: "fallback", keys: ["esc"] }],
  ])("emits request.completed once when frozen while adapter.interrupt is pending (%s)", async (_label, outcome) => {
    const started = deferred();
    const gate = deferred<InterruptResult>();
    const { session, events, requests } = await setupActiveWorkingSession({
      adapterInterrupt: async () => {
        started.resolve();
        return gate.promise;
      },
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

    const pending = session.interrupt("stop-adapter-freeze");
    await started.promise;

    session.freeze("Agent replaced", "Replacement detected.");
    gate.resolve(outcome);
    await pending;

    expect(events.filter((e) => e.type === "request.completed")).toEqual([
      { type: "request.completed", requestId: "stop-adapter-freeze" },
    ]);
    expect(requests.filter((r) => r.method === "pane.interrupt" || r.method === "pane.send_keys")).toEqual([]);
    expect(spyRequested).not.toHaveBeenCalled();
  });

  it("emits request.completed once when frozen while pane.interrupt is pending", async () => {
    const started = deferred();
    const gate = deferred<{ type: "pane_interrupted"; key: string; outcome: "stopped" }>();
    const { session, events, requests, defaultProc } = await setupActiveWorkingSession({
      nativeInterrupt: true,
      onRequest: (method) => {
        if (method === "pane.process_info") return defaultProc();
        if (method === "pane.interrupt") {
          started.resolve();
          return gate.promise;
        }
        return { type: "ok" };
      },
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

    const pending = session.interrupt("stop-native-freeze");
    await started.promise;

    session.freeze("Agent replaced", "Replacement detected.");
    gate.resolve({ type: "pane_interrupted", key: "esc", outcome: "stopped" });
    await pending;

    expect(events.filter((e) => e.type === "request.completed")).toEqual([
      { type: "request.completed", requestId: "stop-native-freeze" },
    ]);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(spyRequested).not.toHaveBeenCalled();
  });

  it("emits request.completed once and skips fallback process_info when frozen before pane.interrupt throws unknown_method", async () => {
    const started = deferred();
    const gate = deferred<unknown>();
    let procCallsAfterInterrupt = 0;
    let interruptStarted = false;
    const { session, events, requests, defaultProc } = await setupActiveWorkingSession({
      nativeInterrupt: true,
      onRequest: (method) => {
        if (method === "pane.process_info") {
          if (interruptStarted) procCallsAfterInterrupt++;
          return defaultProc();
        }
        if (method === "pane.interrupt") {
          interruptStarted = true;
          started.resolve();
          return gate.promise;
        }
        return { type: "ok" };
      },
    });

    const pending = session.interrupt("stop-unknown-method-freeze");
    await started.promise;

    session.freeze("Agent replaced", "Replacement detected.");
    gate.reject(new BackendError("unknown_method", "pane.interrupt unsupported"));
    await pending;

    expect(events.filter((e) => e.type === "request.completed")).toEqual([
      { type: "request.completed", requestId: "stop-unknown-method-freeze" },
    ]);
    expect(procCallsAfterInterrupt).toBe(0);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
  });

  it("emits request.completed once and sends no keys when frozen while pre-write pane.process_info is pending", async () => {
    const started = deferred();
    const gate = deferred<unknown>();
    let procCalls = 0;
    const { session, events, requests, defaultProc } = await setupActiveWorkingSession({
      nativeInterrupt: false,
      onRequest: (method) => {
        if (method === "pane.process_info") {
          procCalls++;
          // First call is inside validateAgent(); second call is the pre-send_keys live check.
          if (procCalls === 2) {
            started.resolve();
            return gate.promise;
          }
          return defaultProc();
        }
        return { type: "ok" };
      },
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

    const pending = session.interrupt("stop-proc-freeze");
    await started.promise;

    session.freeze("Agent replaced", "Replacement detected.");
    gate.resolve(defaultProc());
    await pending;

    expect(events.filter((e) => e.type === "request.completed")).toEqual([
      { type: "request.completed", requestId: "stop-proc-freeze" },
    ]);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(spyRequested).not.toHaveBeenCalled();
  });

  it("emits request.completed once when frozen while pane.send_keys is pending", async () => {
    const started = deferred();
    const gate = deferred<unknown>();
    const { session, events, requests, defaultProc } = await setupActiveWorkingSession({
      nativeInterrupt: false,
      onRequest: (method) => {
        if (method === "pane.process_info") return defaultProc();
        if (method === "pane.send_keys") {
          started.resolve();
          return gate.promise;
        }
        return { type: "ok" };
      },
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

    const pending = session.interrupt("stop-keys-freeze");
    await started.promise;

    session.freeze("Agent replaced", "Replacement detected.");
    gate.resolve({ type: "ok" });
    await pending;

    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(events.filter((e) => e.type === "request.completed")).toEqual([
      { type: "request.completed", requestId: "stop-keys-freeze" },
    ]);
    expect(spyRequested).not.toHaveBeenCalled();
  });

  it("emits request.completed once when an async interrupt call rejects after session.freeze()", async () => {
    const started = deferred();
    const gate = deferred<unknown>();
    const { session, events, defaultProc } = await setupActiveWorkingSession({
      nativeInterrupt: false,
      onRequest: (method) => {
        if (method === "pane.process_info") return defaultProc();
        if (method === "pane.send_keys") {
          started.resolve();
          return gate.promise;
        }
        return { type: "ok" };
      },
    });

    const pending = session.interrupt("stop-reject-after-freeze");
    await started.promise;

    session.freeze("Agent replaced", "Replacement detected.");
    gate.reject(new BackendError("unavailable", "socket dropped"));
    await pending;

    expect(events.filter((e) => e.type === "request.completed")).toEqual([
      { type: "request.completed", requestId: "stop-reject-after-freeze" },
    ]);
    expect(
      events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-failed"),
    ).toHaveLength(1);
  });

  it("does not emit request.completed when session.close() aborts an in-flight interrupt", async () => {
    const started = deferred();
    const gate = deferred<unknown>();
    const { session, events, defaultProc } = await setupActiveWorkingSession({
      nativeInterrupt: false,
      onRequest: (method) => {
        if (method === "pane.process_info") return defaultProc();
        if (method === "pane.send_keys") {
          started.resolve();
          return gate.promise;
        }
        return { type: "ok" };
      },
    });

    const pending = session.interrupt("stop-close");
    await started.promise;

    session.close();
    gate.resolve({ type: "ok" });
    await pending;

    expect(events.filter((e) => e.type === "request.completed")).toEqual([]);
  });
});
