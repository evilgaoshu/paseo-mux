import { afterEach, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { MuxHarnessSession } from "../server/session.js";
import { bindingOf } from "../server/binding.js";
import type { InterruptResult } from "../server/harness/types.js";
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
