import { createSocketProvider } from "./support/socket-backend.js";
import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MUX_BIND_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { BoundSessions } from "../server/bound-sessions.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { FakeConfig, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { ProviderEventSchema, type ProviderConnection, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";

const config: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const bound = (terminalId = "term-live", extra: Record<string, unknown> = {}): ProviderSessionConfig =>
  ({ ...config, providerOptions: { [MUX_BIND_OPTION]: { terminalId, paneId: "pane-live", ...extra } } });
let server: Server | undefined;
let directory: string | undefined;
const connections: ProviderConnection[] = [];
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (directory) await rm(directory, { recursive: true, force: true });
  server = undefined;
  directory = undefined;
});

const liveAgent = (overrides: Record<string, unknown> = {}) => ({ terminal_id: "term-live", pane_id: "pane-live", agent: "fake", name: "demo", cwd: "/work",
  agent_status: "idle", screen_detection_skipped: false, state_labels: {}, tokens: {},
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
  workspace_id: "w1", tab_id: "t1", focused: true, launch_pending: false, interactive_ready: true,
  state_change_seq: 0, completion_seq: null, revision: 0, ...overrides });

async function rig(options: {
  agents?: Array<Record<string, unknown>>;
  isEnabled?: () => Promise<boolean>;
  delay?: number;
  boundSessions?: BoundSessions;
  ignoreDraftControlsProbe?: boolean;
  listCommands?: HarnessAdapter["listCommands"];
  config?: FakeConfig;
  transcriptModel?: string;
  transcriptThinking?: string | null;
} = {}) {
  directory = await mkdtemp(join(tmpdir(), "mux-bind-"));
  const socket = join(directory, "herdr.sock");
  const agents = options.agents ?? [liveAgent()];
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
        pane_id: "pane-live", foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] } } :
        request.method === "agent.list" ? { type: "agent_list", agents } :
        request.method === "agent.prompt" ? { type: "agent_prompted", agent: agents[0] } : { type: "unknown" };
      stream.end(JSON.stringify({ id: request.id, result }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server?.listen(socket, resolve));
  const transcript = new FakeTranscript();
  transcript.set([{ id: "u1", kind: "user", text: "Hello" }, { id: "a1", kind: "assistant", text: "Hi" }]);
  if (options.transcriptModel !== undefined) transcript.model = options.transcriptModel;
  if (options.transcriptThinking !== undefined) transcript.thinkingLevel = options.transcriptThinking;
  const launches: unknown[] = [];
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter(transcript, options.config ? { config: options.config } : undefined),
    ...(options.listCommands ? { listCommands: options.listCommands } : {}),
  };
  const provider = createSocketProvider(adapter, async () => socket, {
    isEnabled: options.isEnabled, bindHistoryDelayMs: options.delay ?? 30, boundSessions: options.boundSessions,
    ignoreDraftControlsProbe: options.ignoreDraftControlsProbe,
    launch: async (launchConfig) => { launches.push(launchConfig); throw new Error("must not launch"); },
  });
  const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  const open = (sessionId: string, requestId: string, sessionConfig = bound()) =>
    connection.send({ type: "session.open", requestId, sessionId, config: sessionConfig, history: "skip" });
  const failure = async (requestId: string) => {
    await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed" && event.requestId === requestId)).toBe(true));
    const event = events.find((candidate) => candidate.type === "request.failed" && candidate.requestId === requestId);
    return event && event.type === "request.failed" ? event.error.message : "";
  };
  return { connection, events, sent, launches, open, failure, transcript };
}
const texts = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "timeline.item" && "text" in event.item ? [event.item.text] : []);

it("binds an existing agent without launching and carries the same persistence discovery offers", async () => {
  const { connection, events, launches, open, sent } = await rig();
  await connection.send({ type: "sessions", requestId: "list", cwd: "/work" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "sessions")).toBe(true));
  const listing = events.find((event) => event.type === "sessions");
  if (listing?.type !== "sessions") throw new Error("Missing listing");
  await open("a", "open");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "open")).toBe(true));
  const opened = events.find((event) => event.type === "session.opened");
  expect(opened).toMatchObject({ requestId: "open", persistence: listing.sessions[0].persistence, cwd: "/work", title: "demo" });
  expect(launches).toEqual([]);
  expect(sent.some((request) => request.method === "agent.start" || request.method === "workspace.create")).toBe(false);
  expect(events.filter((event) => event.type === "session.notice")).toMatchObject([{ notice: { id: "attach", severity: "info",
    description: expect.not.stringContaining("herdr agent attach") } }]);
});

it("re-sends earlier messages as live rows after ready, not before, and keeps later rows behind them", async () => {
  const { events, open, transcript } = await rig({ delay: 80 });
  await open("a", "open");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  expect(texts(events)).toEqual([]);
  await vi.waitFor(() => expect(texts(events)).toEqual(["Hello", "Hi"]));
  const readyAt = events.findIndex((event) => event.type === "session.ready");
  expect(events.findIndex((event) => event.type === "timeline.item")).toBeGreaterThan(readyAt);
  expect(events.filter((event) => event.type === "timeline.item").map((event) => event.type === "timeline.item" && event.item.id))
    .toEqual(transcript.items.map((item) => item.id));
});

it("drops the pending history re-send when the chat is closed first", async () => {
  const { connection, events, open } = await rig({ delay: 60 });
  await open("a", "open");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  await connection.send({ type: "session.close", sessionId: "a", requestId: "close" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.completed" && event.requestId === "close")).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(texts(events)).toEqual([]);
});

it("refuses an agent that is gone, one of another kind, and a malformed option, never launching", async () => {
  const { events, launches, open, failure } = await rig({ agents: [liveAgent(), liveAgent({ terminal_id: "term-other", agent: "other" })] });
  await open("a", "gone", bound("term-missing"));
  expect(await failure("gone")).toBe("The agent in terminal term-missing is no longer running");
  await open("b", "kind", bound("term-other"));
  expect(await failure("kind")).toBe("The agent in terminal term-other is not a Fake agent");
  await open("c", "bad", { ...config, providerOptions: { [MUX_BIND_OPTION]: { paneId: "p" } } });
  expect(await failure("bad")).toBe("Invalid muxBind option: expected { terminalId, paneId? }");
  expect(launches).toEqual([]);
  expect(events.some((event) => event.type === "session.opened")).toBe(false);
});

it("refuses a second bind to the same agent but frees it once the first chat is closed", async () => {
  const { connection, events, open, failure } = await rig();
  await open("a", "first");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "first")).toBe(true));
  await open("b", "second");
  expect(await failure("second")).toBe("This Fake agent is already open in another conversation");
  await connection.send({ type: "session.close", sessionId: "a", requestId: "close" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.completed" && event.requestId === "close")).toBe(true));
  await open("c", "third");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "third")).toBe(true));
});

it("a double tap opens exactly one session", async () => {
  const { events, open } = await rig();
  await open("a", "one");
  await open("b", "two");
  await vi.waitFor(() => expect(events.filter((event) => event.type === "session.ready" || event.type === "request.failed")).toHaveLength(2));
  expect(events.filter((event) => event.type === "session.ready")).toHaveLength(1);
  expect(events.filter((event) => event.type === "request.failed")).toMatchObject([{ error: { message: expect.stringContaining("already open") } }]);
});

it("respects the harness toggle exactly as launch does", async () => {
  const { events, launches, open, failure } = await rig({ isEnabled: async () => false });
  await open("a", "off");
  expect(await failure("off")).toBe("Fake is turned off in the Mux plugin settings");
  expect(launches).toEqual([]);
  expect(events.some((event) => event.type === "session.opened")).toBe(false);
});

it("accepts the native-default model selection on a bind", async () => {
  const { events, open } = await rig();
  await open("a", "open", { ...bound(), model: "native-default" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
});

it("still launches when no bind option is given", async () => {
  const { launches, open, failure } = await rig();
  await open("a", "plain", config);
  expect(await failure("plain")).toBe("must not launch");
  expect(launches).toHaveLength(1);
});

it("sends the history as soon as the client says Paseo is listening, without waiting for the fallback", async () => {
  const boundSessions = new BoundSessions();
  const { events, open } = await rig({ delay: 60_000, boundSessions });
  await open("s1", "o1");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
  expect(texts(events)).toEqual([]);
  expect(boundSessions.flushHistory("term-live")).toBe(1);
  expect(texts(events)).toEqual(["Hello", "Hi"]);
  boundSessions.flushHistory("term-live");
  expect(texts(events)).toEqual(["Hello", "Hi"]);
  expect(boundSessions.flushHistory("term-other")).toBe(0);
});

it("lets a fresh chat bind an agent whose existing chat is read-only", async () => {
  const { events, open } = await rig({ agents: [liveAgent({ agent_session: null })] });
  await open("old", "o1");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "o1")).toBe(true));
  expect(events.some((event) => event.type === "session.notice" && event.notice.title === "History unavailable")).toBe(true);
  await open("new", "o2");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "o2")).toBe(true));
  expect(events.some((event) => event.type === "request.failed")).toBe(false);
});

it("clears muxBind from providerOptions via session.config before ready so Paseo Clear does not re-bind the old pane", async () => {
  const { events, open } = await rig();
  await open("a", "open");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "open")).toBe(true));
  const readyAt = events.findIndex((event) => event.type === "session.ready" && event.requestId === "open");
  const configEvents = events.filter((event) => event.type === "session.config");
  expect(configEvents).toHaveLength(1);
  expect(events.indexOf(configEvents[0]!)).toBeLessThan(readyAt);
  expect(configEvents[0]).toMatchObject({
    type: "session.config",
    sessionId: "a",
    config: { providerOptions: { [MUX_BIND_OPTION]: null } },
  });
});

it("preserves model and thinking when clearing muxBind on bind (live config)", async () => {
  const { events, open } = await rig({ config: new FakeConfig(), delay: 60_000 });
  await open("a", "open");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "open")).toBe(true));
  const configEvents = events.filter((event) => event.type === "session.config");
  expect(configEvents).toHaveLength(1);
  expect(configEvents[0]).toMatchObject({
    type: "session.config",
    sessionId: "a",
    config: {
      model: "fake/reasoner",
      thinkingOption: "medium",
      providerOptions: { [MUX_BIND_OPTION]: null },
    },
  });
});

it("preserves model and thinking when clearing muxBind on bind (transcript-sourced config)", async () => {
  const { events, open } = await rig({ transcriptModel: "gemini-4-neon-high", transcriptThinking: "high", delay: 60_000 });
  await open("a", "open");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "open")).toBe(true));
  const configEvents = events.filter((event) => event.type === "session.config");
  expect(configEvents).toHaveLength(1);
  expect(configEvents[0]).toMatchObject({
    type: "session.config",
    sessionId: "a",
    config: {
      model: "gemini-4-neon-high",
      thinkingOption: "high",
      providerOptions: { [MUX_BIND_OPTION]: null },
    },
  });
});

// Paseo copies the chat's own model into the draft of `/clear`, and updates it only on events sent after `session.ready`.
const configsAfterReady = (events: ProviderEvent[], requestId = "open") => events
  .slice(events.findIndex((event) => event.type === "session.ready" && event.requestId === requestId) + 1)
  .filter((event): event is Extract<ProviderEvent, { type: "session.config" }> => event.type === "session.config");

it("announces the real model and thinking again once Paseo listens to a chat opened with native-default", async () => {
  const boundSessions = new BoundSessions();
  const { events, open } = await rig({ delay: 60_000, boundSessions, transcriptModel: "claude-opus-5-6", transcriptThinking: "high" });
  await open("a", "open", { ...bound(), model: NATIVE_DEFAULT_MODEL });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "open")).toBe(true));
  expect(configsAfterReady(events)).toEqual([]);
  boundSessions.flushHistory("term-live");
  expect(configsAfterReady(events)).toMatchObject([{ sessionId: "a", config: { model: "claude-opus-5-6", thinkingOption: "high" } }]);
  // Once per open.
  boundSessions.flushHistory("term-live");
  expect(configsAfterReady(events)).toHaveLength(1);
});

it("announces the real model on its own when nothing tells the chat that Paseo listens", async () => {
  const { events, open } = await rig({ delay: 60_000, transcriptModel: "claude-opus-5-6", transcriptThinking: "high" });
  // No history to hold back, as after a restart of the daemon: only the timer is left.
  await open("a", "open", { ...bound(), model: NATIVE_DEFAULT_MODEL });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.opened")).toBe(true));
  const opened = events.find((event) => event.type === "session.opened");
  if (opened?.type !== "session.opened" || !opened.persistence) throw new Error("Missing persistence");
  await connections[0]!.send({ type: "session.close", requestId: "close", sessionId: "a" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.completed" && event.requestId === "close")).toBe(true));
  await connections[0]!.send({
    type: "session.open", requestId: "reopen", sessionId: "b", persistence: opened.persistence,
    config: { ...config, model: NATIVE_DEFAULT_MODEL }, history: "skip",
  });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "reopen")).toBe(true));
  expect(configsAfterReady(events, "reopen")).toEqual([]);
  await vi.waitFor(
    () => expect(configsAfterReady(events, "reopen")).toMatchObject([{ sessionId: "b", config: { model: "claude-opus-5-6", thinkingOption: "high" } }]),
    { timeout: 5_000 },
  );
});

it("announces nothing when Paseo already has the real model and thinking, or when they are unknown", async () => {
  const boundSessions = new BoundSessions();
  const known = await rig({ delay: 60_000, boundSessions, transcriptModel: "claude-opus-5-6", transcriptThinking: "high" });
  await known.open("a", "open", { ...bound(), model: "claude-opus-5-6", thinkingOption: "high" });
  await vi.waitFor(() => expect(known.events.some((event) => event.type === "session.ready")).toBe(true));
  boundSessions.flushHistory("term-live");
  expect(configsAfterReady(known.events)).toEqual([]);

  await connections.pop()!.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await rm(directory!, { recursive: true, force: true });
  const unknown = await rig({ delay: 60_000, boundSessions });
  await unknown.open("a", "open", { ...bound(), model: NATIVE_DEFAULT_MODEL });
  await vi.waitFor(() => expect(unknown.events.some((event) => event.type === "session.ready")).toBe(true));
  boundSessions.flushHistory("term-live");
  expect(configsAfterReady(unknown.events)).toEqual([]);
});

it("clears muxBind on readonly binds and when resuming legacy persisted chats that still carry muxBind", async () => {
  const { connection, events, open } = await rig({ agents: [liveAgent({ agent_session: null })] });
  await open("ro", "o1");
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "o1")).toBe(true));
  const opened = events.find((event) => event.type === "session.opened" && event.sessionId === "ro");
  if (opened?.type !== "session.opened" || !opened.persistence) throw new Error("Missing persistence");
  expect(events.filter((event) => event.type === "session.config" && event.sessionId === "ro")).toMatchObject([
    { config: { providerOptions: { [MUX_BIND_OPTION]: null } } },
  ]);

  await connection.send({ type: "session.close", requestId: "close-ro", sessionId: "ro" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.completed" && event.requestId === "close-ro")).toBe(true));

  await connection.send({
    type: "session.open",
    requestId: "resume-legacy",
    sessionId: "resumed",
    persistence: opened.persistence,
    config: bound(),
    history: "skip",
  });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "resume-legacy")).toBe(true));
  const readyAt = events.findIndex((event) => event.type === "session.ready" && event.requestId === "resume-legacy");
  const resumedConfigIdx = events.findIndex((event) => event.type === "session.config" && event.sessionId === "resumed");
  expect(resumedConfigIdx).toBeGreaterThan(-1);
  expect(resumedConfigIdx).toBeLessThan(readyAt);
  expect(events[resumedConfigIdx]).toMatchObject({
    type: "session.config",
    sessionId: "resumed",
    config: { providerOptions: { [MUX_BIND_OPTION]: null } },
  });
});

it("treats muxBind: null as absent and launches instead of rejecting as malformed", async () => {
  const { launches, open, failure } = await rig();
  await open("a", "null-bind", { ...config, providerOptions: { [MUX_BIND_OPTION]: null } });
  expect(await failure("null-bind")).toBe("must not launch");
  expect(launches).toHaveLength(1);
});

it("draft probe guard does not bind a pane and clears inherited muxBind before ready", async () => {
  const { events, launches, sent, open } = await rig({ ignoreDraftControlsProbe: true });
  await open("probe", "req-probe", bound());
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "req-probe")).toBe(true));
  expect(launches).toEqual([]);
  expect(sent).toEqual([]);
  const readyAt = events.findIndex((event) => event.type === "session.ready" && event.requestId === "req-probe");
  const configIdx = events.findIndex((event) => event.type === "session.config" && event.sessionId === "probe");
  expect(configIdx).toBeGreaterThan(-1);
  expect(configIdx).toBeLessThan(readyAt);
  expect(events[configIdx]).toMatchObject({
    type: "session.config",
    sessionId: "probe",
    config: { providerOptions: { [MUX_BIND_OPTION]: null } },
  });
});

it("draft probe publishes the slash commands of the draft's folder before ready, without touching a pane", async () => {
  const cwds: string[] = [];
  const { events, launches, sent, open } = await rig({
    ignoreDraftControlsProbe: true,
    listCommands: async ({ cwd }) => {
      cwds.push(cwd);
      return [
        { name: "/compact", description: "Compact context", kind: "command" },
        { name: "code-review", description: "Review the diff", argumentHint: "[level]", kind: "skill" },
        { name: "compact", description: "Duplicate ignored", kind: "command" },
      ];
    },
  });
  await open("probe", "req-probe", config);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "req-probe")).toBe(true));
  expect(cwds).toEqual(["/work"]);
  // Paseo reads the list as soon as the probe is ready and then closes it, so a later event would be lost.
  expect(events.map((event) => event.type)).toEqual(["session.opened", "session.commands", "session.ready"]);
  expect(events[1]).toEqual({
    type: "session.commands",
    sessionId: "probe",
    commands: [
      { name: "compact", description: "Compact context", kind: "command" },
      { name: "code-review", description: "Review the diff", argumentHint: "[level]", kind: "skill" },
    ],
  });
  expect(launches).toEqual([]);
  expect(sent).toEqual([]);
});

it("draft probe still becomes ready when the slash commands cannot be read", async () => {
  const { events, open } = await rig({
    ignoreDraftControlsProbe: true,
    listCommands: async () => { throw new Error("unreadable"); },
  });
  await open("probe", "req-probe", config);
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" && event.requestId === "req-probe")).toBe(true));
  expect(events.some((event) => event.type === "session.commands" || event.type === "request.failed")).toBe(false);
});
