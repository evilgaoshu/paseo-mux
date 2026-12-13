import { createSocketProvider } from "./support/socket-backend.js";
import { createServer, type Server } from "node:net";
import { mkdtemp, realpath, writeFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { PaneBackendClient } from "../server/backend/composite.js";
import type { BackendCapabilities, GuardedWriteCapability } from "../server/backend/pane-backend.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { classifyPromptDelivery } from "../server/prompt.js";
import { createMuxProvider } from "../server/provider.js";
import { LaunchError, type LaunchResult } from "../server/launch.js";
import { MUX_WORKSPACE_OPTION } from "../shared/model.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeConfig, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { ProviderEventSchema, type ProviderConnection, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";

const config: ProviderSessionConfig = {
  cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true,
};
let server: Server | undefined;
let directory: string | undefined;
const connections: ProviderConnection[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const connection of connections.splice(0)) await connection.close();
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (directory) await rm(directory, { recursive: true, force: true });
  server = undefined;
  directory = undefined;
});

it("imports an active Pi chain and sends a prompt only to its bound idle pane", async () => {
  directory = await mkdtemp(join(tmpdir(), "mux-provider-"));
  const transcript = join(await realpath(directory), "session.jsonl");
  const socket = join(directory, "herdr.sock");
  await writeFile(transcript, [
    JSON.stringify({ type: "session", version: 3, id: "native", cwd: "/work", timestamp: "2026-10-11T17:00:00.000Z" }),
    JSON.stringify({ type: "message", id: "u1", timestamp: "2026-10-11T17:00:01.000Z", parentId: null, message: { role: "user", content: [{ type: "text", text: "Hello" }] } }),
    JSON.stringify({ type: "message", id: "a1", timestamp: "2026-10-11T17:00:02.000Z", parentId: "u1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Hi" }] } }),
    "",
  ].join("\n"));
  const modifiedAt = new Date("2026-10-11T17:05:00.000Z");
  await utimes(transcript, modifiedAt, modifiedAt);
  const agent = {
    terminal_id: "term-1", pane_id: "pane-1", agent: "pi", name: "demo", title: "Demo", cwd: "/work",
    terminal_title: null, terminal_title_stripped: null, display_agent: "pi", agent_status: "idle",
    screen_detection_skipped: false, state_labels: {}, tokens: {},
    agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: transcript },
    workspace_id: "w1", tab_id: "t1", focused: true, launch_pending: false, interactive_ready: true,
    state_change_seq: 0, completion_seq: null, foreground_cwd: "/work", revision: 0,
  };
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  server = createServer((stream) => {
    let bytes = "";
    stream.setEncoding("utf8");
    // A client that closes first must not turn the reply write into an uncaught EPIPE.
    stream.on("error", () => {});
    stream.on("data", (chunk: string) => {
      bytes += chunk;
      if (!bytes.includes("\n")) return;
      const request = JSON.parse(bytes.slice(0, bytes.indexOf("\n"))) as { id: string; method: string; params: Record<string, unknown> };
      sent.push({ method: request.method, params: request.params });
      if (request.method === "events.subscribe") {
        stream.write(JSON.stringify({ id: request.id, result: { type: "subscription_started" } }) + "\n");
        return;
      }
      const result = request.method === "pane.process_info" ? { type: "pane_process_info", process_info: {
        pane_id: "pane-1", foreground_process_group_id: 1234, tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 1234, name: "pi", argv: ["pi"] }],
      } } : request.method === "ping" ? { type: "pong", version: "0.9.3", protocol: 22 } :
        request.method === "agent.list" ? { type: "agent_list", agents: [agent] } :
        request.method === "agent.prompt" ? { type: "agent_prompted", agent } :
        request.method === "integration.list" ? { type: "integration_list", integrations: [{ target: "pi", label: "Pi", command: "pi", available: true, state: "current" }] } :
        { type: "unknown" };
      stream.end(JSON.stringify({ id: request.id, result }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server?.listen(socket, resolve));
  const provider = createSocketProvider({ ...piAdapter,
    inputCompanionStatus: async () => ({ ok: true }),
    inspectInput: async ({ pid }) => ({ pid, instanceId: "test-instance" }),
    submitPrompt: async (target, text, ctx) => {
      const result = await ctx.request("agent.prompt", { target: target.paneId, text }, { signal: ctx.signal });
      return classifyPromptDelivery(result, undefined, { terminalId: target.terminalId, sessionRef: target.ref, accepts: (kind) => kind === "pi" });
    },
  }, async () => socket);
  expect(await provider.status?.({})).toEqual({ available: true });
  const missingCompanion = createSocketProvider({ ...piAdapter,
    inputCompanionStatus: async () => ({ ok: false, diagnostic: "companion missing" }),
  }, async () => socket);
  expect(await missingCompanion.status?.({})).toEqual({ available: true, diagnostic: "companion missing" });
  const throwingCompanion = createSocketProvider({ ...piAdapter,
    inputCompanionStatus: async () => { throw new Error("EACCES"); },
  }, async () => socket);
  expect(await throwingCompanion.status?.({})).toMatchObject({ available: true, diagnostic: expect.stringContaining("EACCES") });
  const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  await connection.send({ type: "sessions", requestId: "list", cwd: "/work" });
  await vi.waitFor(() => expect(events.find((event) => event.type === "sessions")).toBeDefined());
  const listing = events.find((event) => event.type === "sessions");
  if (listing?.type !== "sessions") throw new Error("Missing session list");
  expect(listing.sessions).toHaveLength(1);
  expect(listing.sessions[0].updatedAt).toBe(modifiedAt.toISOString());
  await connection.send({ type: "session.open", requestId: "open", sessionId: "local", config,
    persistence: listing.sessions[0].persistence, history: "replay" });
  await vi.waitFor(() => expect(events.find((event) => event.type === "session.ready")).toBeDefined());
  expect(events.flatMap((event) => event.type === "timeline.item" && "text" in event.item ? [event.item.text] : []))
    .toEqual(["Hello", "Hi"]);
  expect(events.find((event) => event.type === "timeline.item" && event.item.type === "user_message")).toMatchObject({
    item: { text: "Hello" },
  });
  await connection.send({ type: "session.prompt", sessionId: "local", prompt: {
    clientMessageId: "message-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Next" }] },
  } });
  await vi.waitFor(() => expect(sent.some((request) => request.method === "agent.prompt")).toBe(true));
  expect(sent.find((request) => request.method === "agent.prompt")?.params).toMatchObject({ target: "pane-1", text: "Next" });
  await writeFile(transcript, [
    JSON.stringify({ type: "session", version: 3, id: "native", cwd: "/work", timestamp: "2026-10-11T17:00:00.000Z" }),
    JSON.stringify({ type: "message", id: "u1", timestamp: "2026-10-11T17:00:01.000Z", parentId: null, message: { role: "user", content: [{ type: "text", text: "Hello" }] } }),
    JSON.stringify({ type: "message", id: "a1", timestamp: "2026-10-11T17:00:02.000Z", parentId: "u1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Hi" }] } }),
    JSON.stringify({ type: "message", id: "u2", timestamp: "2026-10-11T17:05:01.000Z", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "Next" }] } }),
    JSON.stringify({ type: "message", id: "a2", timestamp: "2026-10-11T17:05:02.000Z", parentId: "u2", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] } }),
    "",
  ].join("\n"));
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.turn" && event.state === "completed")).toBe(true), { timeout: 2500 });
  const committed = events.find((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.messageId === "u2");
  expect(committed).toMatchObject({ item: { text: "Next", clientMessageId: "message-1" } });
  const persisted = events.find((event) => event.type === "session.persistence" &&
    Object.values((event.persistence.data as { submittedMessages: Record<string, string> }).submittedMessages).includes("message-1"));
  if (persisted?.type !== "session.persistence") throw new Error("Missing native message correlation");
  await connection.send({ type: "session.close", sessionId: "local", requestId: "close" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.completed" && event.requestId === "close")).toBe(true));
  await connection.send({ type: "session.open", requestId: "reopen", sessionId: "local", config,
    persistence: persisted.persistence, history: "replay" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "reopen")).toBe(true));
  const replayed = events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.messageId === "u2");
  expect(replayed).toHaveLength(2);
  expect(replayed[1]).toMatchObject({ item: { clientMessageId: "message-1" } });
  agent.agent_status = "working";
  await connection.send({ type: "session.prompt", sessionId: "local", prompt: {
    clientMessageId: "message-2", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Too soon" }] },
  } });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.prompt_result" &&
    event.clientMessageId === "message-2" && event.result.type === "failed")).toBe(true));
  expect(sent.filter((request) => request.method === "agent.prompt")).toHaveLength(1);
  await connection.close();
});

// --- Create path (no persistence): provider dispatch ---------------------------------------
async function createRig(options: { companion?: { ok: boolean; diagnostic?: string }; launch: (signal: AbortSignal) => Promise<LaunchResult>; config?: FakeConfig; isEnabled?: () => Promise<boolean>;
  target?: { socket?: (rigSocket: string) => string } }) {
  directory = await mkdtemp(join(tmpdir(), "mux-create-"));
  const socket = join(directory, "herdr.sock");
  const agent = { terminal_id: "term-new", pane_id: "pane-new", agent: "fake", name: "paseo-abc123", cwd: "/work",
    agent_status: "idle", screen_detection_skipped: false, state_labels: {}, tokens: {},
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "w1", tab_id: "t1", focused: true, launch_pending: false, interactive_ready: true,
    state_change_seq: 0, completion_seq: null, revision: 0 };
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  server = createServer((stream) => {
    let bytes = "";
    stream.setEncoding("utf8");
    // A client that closes first must not turn the reply write into an uncaught EPIPE.
    stream.on("error", () => {});
    stream.on("data", (chunk: string) => {
      bytes += chunk;
      if (!bytes.includes("\n")) return;
      const request = JSON.parse(bytes.slice(0, bytes.indexOf("\n"))) as { id: string; method: string; params: Record<string, unknown> };
      sent.push({ method: request.method, params: request.params });
      if (request.method === "events.subscribe") {
        stream.write(JSON.stringify({ id: request.id, result: { type: "subscription_started" } }) + "\n");
        return;
      }
      const result = request.method === "pane.process_info" ? { type: "pane_process_info", process_info: {
        pane_id: "pane-new", foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] } } :
        request.method === "agent.list" ? { type: "agent_list", agents: [agent] } :
        request.method === "agent.prompt" ? { type: "agent_prompted", agent } : { type: "unknown" };
      stream.end(JSON.stringify({ id: request.id, result }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server?.listen(socket, resolve));
  const adapter = makeFakeAdapter(new FakeTranscript(), { config: options.config });
  const launches: AbortSignal[] = [];
  const launchConfigs: unknown[] = [];
  const provider = createSocketProvider(
    { ...adapter, ...(options.companion ? { inputCompanionStatus: async () => options.companion! } : {}) },
    async () => options.target?.socket?.(socket) ?? socket,
    { isEnabled: options.isEnabled, launch: async (config, signal) => { launches.push(signal); launchConfigs.push(config); return options.launch(signal); } },
  );
  const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message", "session.configure"] });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  return { connection, events, sent, launches, launchConfigs };
}
const launchedAgent = (): LaunchResult => ({ agentName: "paseo-abc123", terminalId: "term-new", paneId: "pane-new",
  tabId: "t1", workspaceId: "w1", createdWorkspace: true, cwd: "/work", sessionRef: { kind: "id", value: "fake-session-1" } });
const openNew = { type: "session.open", requestId: "open", sessionId: "new", config, history: "replay" } as const;

it.each(["native-default", "fake/reasoner"])("resolves launch model %s before invoking the harness", async (model) => {
  const { connection, events, launchConfigs } = await createRig({ launch: async () => launchedAgent() });
  await connection.send({ ...openNew, config: { ...config, model } });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  expect(launchConfigs).toEqual([model === "native-default" ? config : { ...config, model }]);
});

it("creates an agent without persistence, announces how to attach, and admits a prompt", async () => {
  const { connection, events, sent } = await createRig({ companion: { ok: true }, launch: async () => launchedAgent() });
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  expect(events.find((event) => event.type === "session.opened")).toMatchObject({ requestId: "open", persistence: { data: {
    terminalId: "term-new", agentName: "paseo-abc123", sessionRef: { kind: "id", value: "fake-session-1" } } } });
  const notices = events.filter((event) => event.type === "session.notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ notice: { id: "attach", severity: "info",
    description: expect.not.stringContaining("herdr agent attach") } });
  await connection.send({ type: "session.prompt", sessionId: "new", prompt: {
    clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Go" }] } } });
  await vi.waitFor(() => expect(sent.some((request) => request.method === "agent.prompt")).toBe(true));
  expect(sent.find((request) => request.method === "agent.prompt")?.params).toMatchObject({ target: "pane-new", text: "Go" });
});

it("refuses to create when the input companion is missing and never launches", async () => {
  const { connection, events, launches } = await createRig({ companion: { ok: false, diagnostic: "companion missing" },
    launch: async () => launchedAgent() });
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed")).toBe(true));
  expect(events.find((event) => event.type === "request.failed")).toMatchObject({ requestId: "open", error: { message: "companion missing" } });
  expect(launches).toEqual([]);
  expect(events.some((event) => event.type === "session.opened")).toBe(false);
});

it("refuses to launch while the harness toggle is off, lists nothing, and still serves open sessions", async () => {
  let enabled = true;
  const { connection, events, launches, sent } = await createRig({ companion: { ok: true }, launch: async () => launchedAgent(), isEnabled: async () => enabled });
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  enabled = false;
  await connection.send({ ...openNew, requestId: "off", sessionId: "other" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed")).toBe(true));
  expect(events.find((event) => event.type === "request.failed")).toMatchObject({
    requestId: "off", error: { message: expect.stringMatching(/is turned off in the Mux plugin settings/) } });
  expect(launches).toHaveLength(1);
  const listCalls = sent.filter((request) => request.method === "agent.list").length;
  await connection.send({ type: "sessions", requestId: "list", cwd: "/work" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "sessions" && event.requestId === "list")).toBe(true));
  expect(events.find((event) => event.type === "sessions" && event.requestId === "list")).toMatchObject({ sessions: [] });
  expect(sent.filter((request) => request.method === "agent.list").length).toBe(listCalls);
  await connection.send({ type: "session.prompt", sessionId: "new", prompt: {
    clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Go" }] } } });
  await vi.waitFor(() => expect(sent.some((request) => request.method === "agent.prompt")).toBe(true));
  await connection.send({ type: "session.close", requestId: "close", sessionId: "new" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.closed")).toBe(true));
});

it("keeps an open session on the backend socket it opened on after the target changes", async () => {
  let path: string | undefined;
  const { connection, events, sent } = await createRig({ companion: { ok: true }, launch: async () => launchedAgent(),
    target: { socket: (rigSocket) => path ?? rigSocket } });
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  path = join(directory!, "elsewhere.sock");
  await connection.send({ type: "session.prompt", sessionId: "new", prompt: {
    clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Go" }] } } });
  await vi.waitFor(() => expect(sent.some((request) => request.method === "agent.prompt")).toBe(true));
});

it("fails the request on LaunchError and does not leave the session registered", async () => {
  let attempt = 0;
  const { connection, events } = await createRig({ companion: { ok: true }, launch: async () => {
    if (attempt++ === 0) throw new LaunchError("Launch timed out; pane p-9 in workspace w-9 is still running", "timeout");
    return launchedAgent();
  } });
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed")).toBe(true));
  expect(events.find((event) => event.type === "request.failed")).toMatchObject({
    requestId: "open", error: { message: expect.stringContaining("pane p-9") } });
  expect(events.some((event) => event.type === "session.opened")).toBe(false);
  // The id is free again (no "Session already open") and a prompt to it is unknown.
  await connection.send({ type: "session.prompt", sessionId: "new", prompt: {
    clientMessageId: "m0", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "x" }] } } });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.prompt_result")).toBe(true));
  expect(events.find((event) => event.type === "session.prompt_result")).toMatchObject({
    result: { type: "failed", error: { message: "Unknown session" } } });
  await connection.send({ ...openNew, requestId: "retry" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "retry")).toBe(true));
});

it("close during launch aborts the launch and emits no session events afterwards", async () => {
  let release!: (result: LaunchResult) => void;
  const { connection, events, launches } = await createRig({ companion: { ok: true },
    launch: () => new Promise<LaunchResult>((resolve) => { release = resolve; }) });
  await connection.send(openNew);
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  await connection.send({ type: "session.close", sessionId: "new", requestId: "close" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.completed" && event.requestId === "close")).toBe(true));
  expect(launches[0].aborted).toBe(true);
  release(launchedAgent());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(events.map((event) => event.type)).toEqual(["session.closed", "request.completed"]);
});

it("Pi launch args pass model and thinking and never disable extensions (the companion must load)", () => {
  expect(piAdapter.launch!.args({ ...config, model: "m-1", thinkingOption: "high" })).toEqual(["--model", "m-1", "--thinking", "high"]);
  expect(piAdapter.launch!.args(config)).toEqual([]);
  expect(piAdapter.launch!.args({ ...config, model: "m-1" }).join(" ")).not.toContain("--no-extensions");
});

// --- P3.5A: configure capability, catalog and dispatch ---------------------------------------
const catalogOf = (events: ProviderEvent[], requestId: string) => {
  const event = events.find((candidate) => candidate.type === "catalog" && candidate.requestId === requestId);
  if (event?.type !== "catalog") throw new Error(`Missing catalog ${requestId}`);
  return event.catalog;
};

it("advertises session.configure only when the adapter can read and change config", async () => {
  const plain = await createRig({ companion: { ok: true }, launch: async () => launchedAgent() });
  expect(plain.connection.capabilities).not.toContain("session.configure");
  await plain.connection.send(openNew);
  await vi.waitFor(() => expect(plain.events.some((event) => event.type === "session.ready")).toBe(true));
  expect(plain.events.find((event) => event.type === "session.opened")).toMatchObject({ capabilities: expect.not.arrayContaining(["session.configure"]) });
  expect(plain.events.some((event) => event.type === "session.config")).toBe(false);
  await plain.connection.close();

  const configurable = await createRig({ companion: { ok: true }, launch: async () => launchedAgent(), config: new FakeConfig() });
  expect(configurable.connection.capabilities).toContain("session.configure");
  await configurable.connection.send(openNew);
  await vi.waitFor(() => expect(configurable.events.some((event) => event.type === "session.ready")).toBe(true));
  expect(configurable.events.find((event) => event.type === "session.opened")).toMatchObject({ capabilities: expect.arrayContaining(["session.configure"]) });
});

it("offers the native default before any config was read, then models from the cache with per-model thinking options", async () => {
  const config = new FakeConfig();
  const { connection, events } = await createRig({ companion: { ok: true }, launch: async () => launchedAgent(), config });
  await connection.send({ type: "catalog", requestId: "c0", options: { cwd: "/work" } } as never);
  await vi.waitFor(() => expect(events.some((event) => event.type === "catalog")).toBe(true));
  expect(catalogOf(events, "c0")).toEqual({ models: [{ id: "native-default", label: "Configured default", isDefault: true }], modes: [] });
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  await connection.send({ type: "catalog", requestId: "c1", options: { cwd: "/work" } } as never);
  await vi.waitFor(() => expect(events.some((event) => event.type === "catalog" && event.requestId === "c1")).toBe(true));
  const catalog = catalogOf(events, "c1");
  expect(catalog.modes).toEqual([]);
  expect(catalog.models).toEqual([
    { id: "fake/reasoner", label: "Reasoner", description: "fake", contextWindowMaxTokens: 200000, isDefault: true,
      thinkingOptions: [{ id: "off", label: "Off" }, { id: "low", label: "low" }, { id: "medium", label: "medium" }, { id: "high", label: "high" }],
      defaultThinkingOptionId: "medium" },
    { id: "fake/plain", label: "Plain", description: "fake" },
  ]);
});

it("refreshes a stale model cache through a live session and survives a failing refresh", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const config = new FakeConfig();
  const { connection, events } = await createRig({ companion: { ok: true }, launch: async () => launchedAgent(), config });
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  const reads = config.reads;
  await connection.send({ type: "catalog", requestId: "fresh" } as never);
  await vi.waitFor(() => expect(events.some((event) => event.type === "catalog")).toBe(true));
  expect(config.reads).toBe(reads);
  vi.setSystemTime(Date.now() + 6 * 60 * 1000);
  config.models = [...config.models, { id: "fake/new", label: "New", provider: "fake", thinkingLevels: [] }];
  await connection.send({ type: "catalog", requestId: "stale" } as never);
  await vi.waitFor(() => expect(events.some((event) => event.type === "catalog" && event.requestId === "stale")).toBe(true));
  expect(config.reads).toBe(reads + 1);
  expect(catalogOf(events, "stale").models.map((model) => model.id)).toEqual(["fake/reasoner", "fake/plain", "fake/new"]);
  vi.setSystemTime(Date.now() + 6 * 60 * 1000);
  config.readError = new Error("companion gone");
  await connection.send({ type: "catalog", requestId: "failing" } as never);
  await vi.waitFor(() => expect(events.some((event) => event.type === "catalog" && event.requestId === "failing")).toBe(true));
  expect(catalogOf(events, "failing").models).toHaveLength(3);
});

it("dispatches session.configure: config first then completion, and fails an unknown session", async () => {
  const config = new FakeConfig();
  const { connection, events } = await createRig({ companion: { ok: true }, launch: async () => launchedAgent(), config });
  await connection.send({ type: "session.configure", requestId: "ghost", sessionId: "nope", changes: { model: "fake/plain" } });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed" && event.requestId === "ghost")).toBe(true));
  await connection.send(openNew);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  await connection.send({ type: "session.configure", requestId: "cfg", sessionId: "new", changes: { thinkingOption: "high" } });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.completed" && event.requestId === "cfg")).toBe(true));
  const tail = events.slice(events.findIndex((event) => event.type === "session.ready"));
  const configs = tail.filter((event) => event.type === "session.config");
  expect(configs.at(-1)).toMatchObject({ config: { model: "fake/reasoner", thinkingOption: "high" } });
  expect(tail.map((event) => event.type).lastIndexOf("session.config")).toBeLessThan(tail.findIndex((event) => event.type === "request.completed"));
});

// --- Companion fallback capability gate (issue #354) -----------------------------------------
function makeCapabilities(guardedWrite: GuardedWriteCapability): BackendCapabilities {
  return {
    closePane: false,
    processIdentity: { local: false, remote: false },
    guardedWrite,
    terminalAttach: false,
    ansiScreenRead: false,
  };
}

function makeFakeBackendClient(options: {
  capabilities?: PaneBackendClient["capabilities"];
  ping?: PaneBackendClient["ping"];
}): PaneBackendClient {
  const agent = {
    terminal_id: "term-new", pane_id: "pane-new", agent: "fake", name: "paseo-abc123", cwd: "/work",
    agent_status: "idle", screen_detection_skipped: false, state_labels: {}, tokens: {},
    agent_session: { source: "fake:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "w1", tab_id: "t1", focused: true, launch_pending: false, interactive_ready: true,
    state_change_seq: 0, completion_seq: null, revision: 0,
  };
  return {
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "pane-new",
            foreground_process_group_id: 77,
            tty: "/dev/pts/fake",
            foreground_processes: [{ pid: 77, name: "fake" }],
          },
        };
      }
      if (method === "agent.list") return { type: "agent_list", agents: [agent] };
      if (method === "agent.prompt") return { type: "agent_prompted", agent };
      return { type: "unknown" };
    }),
    ping: options.ping ?? (async () => ({ type: "pong", version: "1.0.0", protocol: 1 })),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
  };
}

async function createCapabilityRig(options: {
  createClient?: () => Promise<PaneBackendClient>;
  companion?: { ok: boolean; diagnostic?: string };
}) {
  const launches: unknown[] = [];
  const adapter = makeFakeAdapter(new FakeTranscript());
  const provider = createMuxProvider(
    { ...adapter, inputCompanionStatus: async () => options.companion ?? { ok: false, diagnostic: "companion missing" } },
    async () => "/tmp/unused.sock",
    {
      ...(options.createClient ? { createClient: options.createClient } : {}),
      launch: async (launchConfig) => {
        launches.push(launchConfig);
        return launchedAgent();
      },
    },
  );
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["session.list", "session.persistence", "prompt.message"],
  });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  return { connection, events, launches };
}

it.each(["best-effort", "atomic"] as const)(
  "allows launching without companion when backend capabilities declare guardedWrite=%s without calling ping",
  async (guardedWrite) => {
    const ping = vi.fn(async () => {
      if (guardedWrite === "atomic") throw new Error("ping must not be called");
      return { type: "pong" as const, version: "1.0.0", protocol: 1, capabilities: { backend: "custom-unknown" } };
    });
    const backend = makeFakeBackendClient({
      capabilities: () => makeCapabilities(guardedWrite),
      ping,
    });
    const { connection, events, launches } = await createCapabilityRig({ createClient: async () => backend });
    await connection.send(openNew);
    await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
    expect(launches).toHaveLength(1);
    expect(ping).not.toHaveBeenCalled();
  },
);

it.each(["none", "omitted"] as const)(
  "refuses launching without companion when backend capabilities are %s even if ping advertises known backends",
  async (mode) => {
    const ping = vi.fn(async () => ({
      type: "pong" as const,
      version: "1.0.0",
      protocol: 1,
      capabilities: { backend: "tmux", availableBackends: ["herdr-core", "tmux", "rex"] },
    }));
    const backend = makeFakeBackendClient({
      capabilities: mode === "none" ? () => makeCapabilities("none") : undefined,
      ping,
    });
    const { connection, events, launches } = await createCapabilityRig({ createClient: async () => backend });
    await connection.send(openNew);
    await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed")).toBe(true));
    expect(events.find((event) => event.type === "request.failed")).toMatchObject({
      requestId: "open",
      error: { message: "companion missing" },
    });
    expect(launches).toEqual([]);
    expect(events.some((event) => event.type === "session.opened")).toBe(false);
    expect(ping).not.toHaveBeenCalled();
  },
);

it.each(["rejected", "omitted"] as const)(
  "refuses launching without companion when createClient is %s",
  async (mode) => {
    const { connection, events, launches } = await createCapabilityRig({
      createClient: mode === "rejected" ? async () => { throw new Error("backend unavailable"); } : undefined,
    });
    await connection.send(openNew);
    await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed")).toBe(true));
    expect(events.find((event) => event.type === "request.failed")).toMatchObject({
      requestId: "open",
      error: { message: "companion missing" },
    });
    expect(launches).toEqual([]);
    expect(events.some((event) => event.type === "session.opened")).toBe(false);
  },
);

it("scopes companion fallback capability check to trimmed muxWorkspaceId when provided", async () => {
  const ping = vi.fn(async () => { throw new Error("ping must not be called"); });
  const capabilities = vi.fn((paneId?: string) =>
    makeCapabilities(paneId === "custom:ws-guarded" ? "best-effort" : "none"),
  );
  const backend = makeFakeBackendClient({ capabilities, ping });
  const { connection, events, launches } = await createCapabilityRig({ createClient: async () => backend });

  await connection.send({
    ...openNew,
    requestId: "open-guarded",
    sessionId: "s-guarded",
    config: { ...config, providerOptions: { [MUX_WORKSPACE_OPTION]: "  custom:ws-guarded  " } },
  });
  await vi.waitFor(() =>
    expect(events.some((event) => event.type === "session.ready" && event.requestId === "open-guarded")).toBe(true),
  );
  expect(launches).toHaveLength(1);
  expect(capabilities).toHaveBeenCalledWith("custom:ws-guarded");

  await connection.send({
    ...openNew,
    requestId: "open-unguarded",
    sessionId: "s-unguarded",
    config: { ...config, providerOptions: { [MUX_WORKSPACE_OPTION]: "  custom:ws-unguarded  " } },
  });
  await vi.waitFor(() =>
    expect(events.some((event) => event.type === "request.failed" && event.requestId === "open-unguarded")).toBe(true),
  );
  expect(events.find((event) => event.type === "request.failed" && event.requestId === "open-unguarded")).toMatchObject({
    error: { message: "companion missing" },
  });
  expect(launches).toHaveLength(1);
  expect(capabilities).toHaveBeenCalledWith("custom:ws-unguarded");

  capabilities.mockClear();
  await connection.send({
    ...openNew,
    requestId: "open-blank",
    sessionId: "s-blank",
    config: { ...config, providerOptions: { [MUX_WORKSPACE_OPTION]: "   " } },
  });
  await vi.waitFor(() =>
    expect(events.some((event) => event.type === "request.failed" && event.requestId === "open-blank")).toBe(true),
  );
  expect(capabilities).toHaveBeenCalledWith();
  expect(ping).not.toHaveBeenCalled();
});
