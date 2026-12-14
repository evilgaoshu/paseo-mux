import { afterEach, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent, type ProviderPrompt, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { MuxHarnessSession } from "../server/session.js";
import { pendingBinding, type SessionDeps } from "../server/session-types.js";
import { LaunchError, type LaunchResult } from "../server/launch.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

const config: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const launched = (overrides: Partial<LaunchResult> = {}): LaunchResult => ({
  agentName: "paseo-abc123", terminalId: "hc:t1", paneId: "pane", tabId: "t", workspaceId: "w",
  createdWorkspace: false, cwd: "/work", sessionRef: { kind: "id", value: "fake-session-1" }, ...overrides,
});
function makeAgent(sessionRef: { kind: "id" | "path"; value: string } | null = { kind: "id", value: "fake-session-1" }): AgentInfo {
  return { terminal_id: "hc:t1", pane_id: "pane", agent: "fake", name: "paseo-abc123", agent_status: "idle",
    ...(sessionRef ? { agent_session: { source: "herdr:fake", agent: "fake", ...sessionRef } } : {}),
    workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false,
    state_labels: {}, tokens: {}, launch_pending: false, interactive_ready: true,
    state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 };
}
const prompt = (id: string): ProviderPrompt => ({ clientMessageId: id, delivery: "auto",
  input: { type: "message", content: [{ type: "text", text: "hello" }] } });

const sessions: MuxHarnessSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

function setup(options: { launch?: SessionDeps["launch"]; agent?: AgentInfo } = {}) {
  const agent = options.agent ?? makeAgent();
  const adapter = makeFakeAdapter(new FakeTranscript());
  const events: ProviderEvent[] = [];
  const delivered: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const session = new MuxHarnessSession("created", pendingBinding(adapter, config.cwd), {
    adapter, listAgents: async () => [agent],
    request: mockBackendRequest(async (method, params) => {
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: {
        pane_id: "pane", foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } };
      delivered.push({ method, params });
      return { type: "agent_prompted", agent };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(ProviderEventSchema.parse(event)),
        launch: options.launch ?? (async () => launched()),
  });
  sessions.push(session);
  return { session, events, delivered, agent };
}
const notices = (events: ProviderEvent[]) => events.filter((event) => event.type === "session.notice");

it("creates: opened carries launch identity, ready, one attach notice, then prompts normally", async () => {
  const { session, events, delivered } = setup();
  await session.create(config, "replay", "req");
  const opened = events.find((event) => event.type === "session.opened");
  expect(opened).toMatchObject({ requestId: "req", title: "paseo-abc123", cwd: "/work", persistence: { data: {
    terminalId: "hc:t1", agentName: "paseo-abc123", sessionRef: { kind: "id", value: "fake-session-1" }, harness: "fake" } } });
  // validateAgent persists the captured occupant identity between opened and ready.
  expect(events.map((event) => event.type)).toEqual(["session.opened", "session.persistence", "session.ready", "session.notice"]);
  expect(notices(events)).toHaveLength(1);
  expect(notices(events)[0]).toMatchObject({ notice: { id: "attach", severity: "info",
    description: expect.stringContaining("Attach from a terminal with: herdr-core attach t1") } });
  expect(session.state.outcome).toBe("active");
  await session.live.reconcile();
  await session.prompt(prompt("first"));
  expect(delivered.map((request) => request.method)).toEqual(["agent.prompt"]);
  expect(events.filter((event) => event.type === "session.prompt_result" && event.result.type === "failed")).toEqual([]);
});

it("lets the adapter see the launched occupant's input channel before the first binding, so it is not frozen moments later", async () => {
  const { session, events } = setup();
  let channelLive = false;
  const order: string[] = [];
  // The launched agent's input channel comes up just after the backend reports it ready (e.g. Pi's companion socket).
  session.adapter.awaitLaunchedInput = async (pid) => { order.push(`await:${pid}`); channelLive = true; };
  vi.spyOn(session.adapter, "inspectInput").mockImplementation(async ({ pid }) => {
    order.push("inspect");
    return { pid, instanceId: channelLive ? "channel:100" : "fallback:100" };
  });
  await session.create(config, "replay", "req");
  channelLive = true;
  await session.live.reconcile();
  expect(session.state.outcome).toBe("active");
  expect(session.state.binding.occupant?.instanceId).toBe("channel:100");
  expect(order[0]).toBe("await:100");
  expect(events.some((event) => event.type === "session.notice" && event.notice.id !== "attach")).toBe(false);
});

it("a failing launched-input wait never blocks or freezes the created chat", async () => {
  const { session } = setup();
  session.adapter.awaitLaunchedInput = async () => { throw new Error("probe exploded"); };
  await session.create(config, "replay", "req");
  expect(session.state.outcome).toBe("active");
});

it("leaves the attach command out for a terminal no current backend owns", async () => {
  const { session, events } = setup({ launch: async () => launched({ terminalId: "t-legacy" }), agent: { ...makeAgent(), terminal_id: "t-legacy" } });
  await session.create(config, "skip", "req");
  expect(notices(events)[0]!.notice.description).not.toMatch(/Attach from a terminal|herdr agent attach/);
});

it("a launch that reports no session ref stays running but read-only, and says how to attach", async () => {
  const { session, events, delivered } = setup({ launch: async () => launched({ sessionRef: null }), agent: makeAgent(null) });
  await session.create(config, "replay", "req");
  expect(events.find((event) => event.type === "session.opened")).toMatchObject({ persistence: { data: { sessionRef: null } } });
  expect(events.some((event) => event.type === "session.ready")).toBe(true);
  expect(session.state.outcome).toBe("readonly");
  expect(notices(events).map((event) => event.notice.id)).toEqual(["history-or-agent-unavailable", "attach"]);
  expect(notices(events)[1]).toMatchObject({ notice: { description: expect.stringMatching(/herdr-core attach t1.*read-only/) } });
  await session.prompt(prompt("blocked"));
  expect(delivered).toEqual([]);
});

it("an open failure after a successful launch fails the request but says where the agent is", async () => {
  const { session, events } = setup();
  vi.spyOn(session.adapter, "resolveTranscript").mockRejectedValue(new Error("transcript index unreadable"));
  await expect(session.create(config, "replay", "req")).rejects.toThrow(
    "transcript index unreadable. The agent keeps running in its terminal; attach with: herdr-core attach t1");
  expect(notices(events)).toEqual([]);
});

it("a launch failure propagates its message and emits no session events", async () => {
  const { session, events } = setup({ launch: async () => { throw new LaunchError("pane p-1 in workspace w-1 timed out", "timeout"); } });
  await expect(session.create(config, "skip", "req")).rejects.toThrow("pane p-1 in workspace w-1 timed out");
  expect(events).toEqual([]);
});

it("close during launch aborts the launch signal and emits nothing afterwards", async () => {
  let signal!: AbortSignal;
  let finish!: (result: LaunchResult) => void;
  const { session, events } = setup({ launch: (_config, abort) => { signal = abort;
    return new Promise<LaunchResult>((resolve) => { finish = resolve; }); } });
  const creating = session.create(config, "replay", "req");
  await Promise.resolve();
  expect(signal.aborted).toBe(false);
  session.close();
  expect(signal.aborted).toBe(true);
  finish(launched());
  await creating;
  expect(events).toEqual([]);
});

it("close during launch with a launcher that rejects on abort stays quiet", async () => {
  const { session, events } = setup({ launch: (_config, abort) => new Promise<LaunchResult>((_resolve, reject) => {
    abort.addEventListener("abort", () => reject(new LaunchError("aborted", "aborted"))); }) });
  const creating = session.create(config, "skip", "req");
  session.close();
  await expect(creating).rejects.toThrow("aborted");
  expect(events).toEqual([]);
});

it("refuses to create when no launcher is wired", async () => {
  const { session } = setup();
  const bare = new MuxHarnessSession("x", pendingBinding(session.adapter, "/work"), { ...session.deps, launch: undefined });
  await expect(bare.create(config, "skip")).rejects.toThrow(/not supported/);
});

it("surfaces an unreachable launch failure as the create error message", async () => {
  const { session } = setup({ launch: async () => { throw new LaunchError("The terminal backend became unreachable during launch; the agent was probably stopped with it", "unreachable"); } });
  await expect(session.create(config, "replay", "req")).rejects.toThrow("The terminal backend became unreachable during launch");
});
