import { afterEach, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderConnection, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { OpenSessions } from "../server/bound-sessions.js";
import type { ManagementContext } from "../server/rpc-context.js";
import { registerChatReadyRpc } from "../server/rpc-reconnect.js";
import { MUX_ORIGIN_OPTION, MUX_RESUME_OPTION } from "../shared/model.js";
import { FakeBackend } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { createSocketProvider } from "./support/socket-backend.js";

const resolveOrigin = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../server/provider-origin.js", async (original) => ({ ...(await original<object>()), resolveEligibleOrigin: resolveOrigin }));

const ID = "00000000-0000-4000-8000-00000000000a";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { resolveOrigin.mockClear(); for (const close of cleanup.splice(0).reverse()) await close(); });

async function rig() {
  const fake = await FakeBackend.create();
  cleanup.push(() => fake.close());
  fake.reply("agent.list", { type: "agent_list", agents: [{ terminal_id: "term-live", pane_id: "pane-live", agent: "fake", name: "demo", cwd: "/work", foreground_cwd: "/work",
    agent_status: "idle", agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: ID }, workspace_id: "w1", tab_id: "t1", focused: true, interactive_ready: true, revision: 0 }] });
  fake.reply("pane.process_info", { type: "pane_process_info", process_info: {
    pane_id: "pane-live", foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] } });
  const transcript = new FakeTranscript();
  transcript.set([{ id: "u1", kind: "user", text: "Earlier question" }, { id: "a1", kind: "assistant", text: "Earlier answer" }] as never);
  const openSessions = new OpenSessions();
  const launch = vi.fn(async () => ({ agentName: "demo", terminalId: "term-live", paneId: "pane-live", tabId: "t1", workspaceId: "w1",
    createdWorkspace: false, cwd: "/work", sessionRef: { kind: "id" as const, value: ID } }));
  const provider = createSocketProvider(makeFakeAdapter(transcript), async () => fake.socketPath, { bindHistoryDelayMs: 60_000, launch, openSessions, ignoreDraftControlsProbe: true });
  const connection: ProviderConnection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
  cleanup.push(async () => { await connection.close(); });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const open = async (env: Record<string, string>, providerOptions: ProviderSessionConfig["providerOptions"]) => {
    await connection.send({ type: "session.open", requestId: "r", sessionId: "s", history: "skip", config: { cwd: "/work", env, mcpServers: {}, settings: {}, persist: true, providerOptions } });
    await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  };
  let ready!: (input: { terminalId?: string; agentId?: string }) => Promise<{ flushed: number }>;
  registerChatReadyRpc({ handle: ((_rpc: unknown, handler: typeof ready) => { ready = handler; }) as never }, { deps: { openSessions } } as unknown as ManagementContext);
  const rows = () => events.flatMap((event) => (event.type === "timeline.item" && "text" in event.item ? [event.item.text] : []));
  return { open, events, rows, launch, ready: (input: Parameters<typeof ready>[0]) => ready(input) };
}
const cleared = (events: ProviderEvent[], key: string) => JSON.stringify(events).includes(`"${key}":null`);

it("a resumed chat sends its earlier conversation once the client is listening, and clears the one-shot option", async () => {
  const world = await rig();
  await world.open({ PASEO_AGENT_ID: "agent-1" }, { [MUX_RESUME_OPTION]: ID });
  expect(world.launch).toHaveBeenCalledOnce();
  expect(world.rows()).toEqual([]);
  expect(await world.ready({ agentId: "another-agent" })).toEqual({ flushed: 0 });
  expect(world.rows()).toEqual([]);
  expect(await world.ready({ agentId: "agent-1" })).toEqual({ flushed: 1 });
  await vi.waitFor(() => expect(world.rows()).toEqual(["Earlier question", "Earlier answer"]));
  await world.ready({ agentId: "agent-1" });
  expect(world.rows()).toHaveLength(2);
  expect(cleared(world.events, MUX_RESUME_OPTION)).toBe(true);
  // The picked id is not kept anywhere but as the bound session.
  expect(JSON.stringify(world.events)).not.toContain(`"${MUX_RESUME_OPTION}":"`);
});

it("a new chat has no earlier conversation to send", async () => {
  const world = await rig();
  await world.open({ PASEO_AGENT_ID: "agent-1" }, {});
  await world.ready({ agentId: "agent-1" });
  expect(world.rows()).toEqual([]);
  expect(cleared(world.events, MUX_RESUME_OPTION)).toBe(false);
});

it("a draft probe never starts the picked session and clears the option", async () => {
  const world = await rig();
  await world.open({}, { [MUX_RESUME_OPTION]: ID });
  expect(world.launch).not.toHaveBeenCalled();
  expect(cleared(world.events, MUX_RESUME_OPTION)).toBe(true);
});

it("a resume never takes over the pane of the chat it was started from", async () => {
  const origin = { [MUX_ORIGIN_OPTION]: { terminalId: "term-live", paneId: "pane-live", agentId: "agent-1" } };
  await (await rig()).open({ PASEO_AGENT_ID: "agent-2" }, origin);
  expect(resolveOrigin).toHaveBeenCalledOnce();
  resolveOrigin.mockClear();
  const world = await rig();
  await world.open({ PASEO_AGENT_ID: "agent-2" }, { [MUX_RESUME_OPTION]: ID, ...origin });
  expect(resolveOrigin).not.toHaveBeenCalled();
  expect(world.launch).toHaveBeenCalledOnce();
});
