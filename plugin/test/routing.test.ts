import { createSocketProvider, registerSocketRpcs } from "./support/socket-backend.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createResolver } from "../server/harness/resolve.js";
import { persistenceOf } from "../server/binding.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { FakeBackend } from "./fake-backend.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import type { z } from "zod";
import { muxOverviewRpc } from "../shared/rpc.js";
import { ProviderEventSchema, type ProviderConnection, type ProviderEvent, type ProviderPersistence, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";

/**
 * F3 routing with two providers over one FakeBackend: a specific adapter claiming kind "fake"
 * and a fallback ("any") adapter that cannot launch and needs no backend integration.
 */
const config: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };

const paneAgent = (terminalId: string, paneId: string, kind: string | null, agentSession: { kind: "id"; value: string } | null) => ({
  terminal_id: terminalId, pane_id: paneId, agent: kind, name: null, cwd: "/work",
  agent_status: "idle" as const, screen_detection_skipped: false, state_labels: {}, tokens: {},
  ...(agentSession ? { agent_session: { source: `herdr:${kind}`, agent: kind ?? "", ...agentSession } } : { agent_session: null }),
  workspace_id: "w1", tab_id: "tab1", focused: false, launch_pending: false, interactive_ready: true,
  state_change_seq: 0, completion_seq: null, revision: 0,
});

let fake: FakeBackend;
const connections: ProviderConnection[] = [];
beforeEach(async () => {
  fake = await FakeBackend.create();
  const agents = [
    paneAgent("term-fake", "pane-fake", "fake", { kind: "id", value: "fake-session-1" }),
    paneAgent("term-other", "pane-other", "other", { kind: "id", value: "other-session-1" }),
    paneAgent("term-null", "pane-null", null, null),
  ];
  fake.reply("ping", { type: "pong", version: "0.9.3", protocol: 22 });
  fake.reply("agent.list", { type: "agent_list", agents });
  fake.reply("integration.list", { type: "integration_list", integrations: [{ target: "fake", label: "Fake", command: "fake", available: true, state: "current" }] });
  fake.handle("pane.process_info", (request, stream) => {
    const paneId = (request.params as { pane_id?: string }).pane_id ?? "pane-fake";
    stream.end(JSON.stringify({ id: request.id, result: { type: "pane_process_info", process_info: {
      pane_id: paneId, foreground_process_group_id: 77, tty: "/dev/pts/fake", foreground_processes: [{ pid: 77, name: "fake" }] } } }) + "\n");
  });
});
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  await fake.close();
});

const specific = makeFakeAdapter(undefined, { id: "fake", nativeKinds: ["fake"] });
const generic: typeof specific = makeFakeAdapter(undefined, { id: "generic", nativeKinds: "any", launch: null, muxIntegration: null });
const resolver = createResolver([specific, generic]);

async function connect(adapter: typeof specific): Promise<{ connection: ProviderConnection; events: ProviderEvent[] }> {
  const provider = createSocketProvider(adapter, async () => fake.socketPath, { resolver });
  const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  return { connection, events };
}

const sessionList = async (events: ProviderEvent[], requestId: string): Promise<string[]> => {
  await vi.waitFor(() => expect(events.some((event) => event.type === "sessions" && event.requestId === requestId)).toBe(true));
  const listing = events.find((event) => event.type === "sessions" && event.requestId === requestId);
  if (listing?.type !== "sessions") throw new Error(`Missing session list ${requestId}`);
  return listing.sessions.map((summary) => (summary.persistence.data as { terminalId: string }).terminalId);
};

it("two providers list disjoint panes: the specific kind beats the fallback for new work", async () => {
  const specificSide = await connect(specific);
  const genericSide = await connect(generic);
  await specificSide.connection.send({ type: "sessions", requestId: "specific" });
  await genericSide.connection.send({ type: "sessions", requestId: "generic" });
  const specificTerminals = await sessionList(specificSide.events, "specific");
  const genericTerminals = await sessionList(genericSide.events, "generic");
  expect(specificTerminals).toEqual(["term-fake"]);
  expect(genericTerminals).toEqual(["term-other", "term-null"]);
  expect(specificTerminals.filter((terminalId) => genericTerminals.includes(terminalId))).toEqual([]);
});

it("muxBind of a specifically-claimed pane through the fallback provider is rejected", async () => {
  const { connection, events } = await connect(generic);
  await connection.send({ type: "session.open", requestId: "bind", sessionId: "s1", history: "skip",
    config: { ...config, providerOptions: { [MUX_BIND_OPTION]: { terminalId: "term-fake" } } } });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed" && event.requestId === "bind")).toBe(true));
  expect(events.find((event) => event.type === "request.failed" && event.requestId === "bind")).toMatchObject({
    error: { message: "The agent in terminal term-fake is not a Fake agent" },
  });
});

it("a provider whose adapter has no launch spec refuses to create, with no backend I/O", async () => {
  const { connection, events } = await connect(generic);
  await connection.send({ type: "session.open", requestId: "create", sessionId: "s1", config, history: "replay" });
  await vi.waitFor(() => expect(events.some((event) => event.type === "request.failed" && event.requestId === "create")).toBe(true));
  expect(events.find((event) => event.type === "request.failed" && event.requestId === "create")).toMatchObject({
    error: { message: expect.stringMatching(/Fake agents can't be started from Paseo/) },
  });
  expect(fake.requestsFor("agent.start")).toHaveLength(0);
  expect(fake.requestsFor("workspace.create")).toHaveLength(0);
  expect(fake.requestsFor("pane.process_info")).toHaveLength(0);
});

it("status() checks the integration only for adapters that require one", async () => {
  const providerGeneric = createSocketProvider(generic, async () => fake.socketPath, { resolver });
  expect(await providerGeneric.status?.({})).toEqual({ available: true });
  expect(fake.requestsFor("integration.list")).toHaveLength(0);
  const providerSpecific = createSocketProvider(specific, async () => fake.socketPath, { resolver });
  expect(await providerSpecific.status?.({})).toEqual({ available: true });
  expect(fake.requestsFor("integration.list")).toHaveLength(1);
});

it("enablePi hides and restores Pi routing without changing Generic routing", async () => {
  fake.reply("workspace.list", { type: "workspace_list", workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "tab1", agent_status: "idle" }] });
  fake.reply("tab.list", { type: "tab_list", tabs: [{ tab_id: "tab1", workspace_id: "w1", number: 1, label: "one", focused: false, pane_count: 1, agent_status: "idle" }] });
  fake.reply("pane.list", { type: "pane_list", panes: [] });
  fake.reply("agent.list", { type: "agent_list", agents: [
    paneAgent("term-pi", "pane-pi", "pi", null),
    paneAgent("term-other", "pane-other", "claude", null),
  ] });
  const harnesses = [piAdapter, genericAdapter];
  let piEnabled = false;
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  registerSocketRpcs({ handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => { handlers.set(contract.name, handler); }) as never }, {
    socketPath: fake.socketPath, readSettings: async () => ({ piEnabled, enabled: (adapterId: string) => piEnabled || adapterId !== "pi" }),
    connect: async () => ({ version: "0.9.3" }),
    harnesses,
    companionStatus: async () => ({ state: "current", path: "/fake/ext/paseo-mux-pi-input.ts" }),
    resolver: createResolver(harnesses),
    env: { PATH: "/nonexistent" },
  });
  const overview = () => handlers.get(muxOverviewRpc.name)!({}, {
    paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } },
  }) as Promise<z.infer<typeof muxOverviewRpc.output>>;
  const disabled = await overview();
  expect(disabled.piEnabled).toBe(false);
  const [piRow, genericRow] = disabled.workspaces[0].tabs[0].agents;
  expect(piRow).toMatchObject({ kind: "pi", harness: null, provider: null, canRestart: false, inputReady: null, inputMode: null, duplicateChatIds: [] });
  expect(genericRow).toMatchObject({ kind: "claude", provider: "mux-generic" });
  // Disabled harness skips inputReady/companion probes; only the single cached overview closeIdentity read occurs.
  const piProcReads = fake.requestsFor("pane.process_info").filter((request) => request.params.pane_id === "pane-pi");
  expect(piProcReads).toHaveLength(1);
  expect(piProcReads[0]?.params.cached).toBe(true);

  piEnabled = true;
  const enabled = await overview();
  expect(enabled.piEnabled).toBe(true);
  expect(enabled.workspaces[0].tabs[0].agents).toMatchObject([
    { kind: "pi", harness: "Pi", provider: "mux-pi" },
    { kind: "claude", provider: "mux-generic" },
  ]);
});

// A fallback chat imported while the backend listed its pane without a kind: the pane is detected as "fake" before the import opens.
const importedGeneric = (occupant?: { pid: number; tty: string | null; instanceId: string }) => persistenceOf({
  harness: "generic", terminalId: "term-fake", agentName: null,
  sessionRef: { kind: "id", value: "fake-session-1" }, cwd: "/work", submittedMessages: {}, ...(occupant ? { occupant } : {}),
});
const openPersisted = async (persistence: ProviderPersistence) => {
  const { connection, events } = await connect(generic);
  await connection.send({ type: "session.open", requestId: "open", sessionId: "s1", config, history: "skip", persistence });
  await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready" || event.type === "request.failed")).toBe(true));
  return events.flatMap((event) => (event.type === "session.notice" ? [event.notice.title] : []));
};

it("the first validation of an imported fallback chat refuses a pane that now routes to a specific adapter", async () => {
  expect(await openPersisted(importedGeneric())).toEqual(["This pane is handled by another provider"]);
  // Refused before any process read, so nothing was inspected or driven for the fallback.
  expect(fake.requestsFor("pane.process_info")).toHaveLength(0);
});

it("a fallback chat that already has an occupant still validates after the pane is detected as a specific kind", async () => {
  expect(await openPersisted(importedGeneric({ pid: 77, tty: "/dev/pts/fake", instanceId: "fake-instance" }))).toEqual([]);
  expect(fake.requestsFor("pane.process_info").length).toBeGreaterThan(0);
});

it("aborting the discovery scope aborts a pane read that passed its own long-lived signal", async () => {
  fake.handle("pane.read", () => {}); // never answers: the read ends only by abort
  const longLived = new AbortController();
  const reads: Array<Promise<unknown>> = [];
  const paneGeneric = makeFakeAdapter(undefined, {
    id: "pgeneric", nativeKinds: "any", binding: "pane", turnEvidence: "status", launch: null, muxIntegration: null,
    paneReader: (observation) => {
      const read = observation.request("pane.read", { pane_id: observation.paneId() ?? "" }, { signal: longLived.signal });
      read.catch(() => {});
      reads.push(read);
      return "";
    },
  });
  const provider = createSocketProvider(paneGeneric, async () => fake.socketPath, { resolver: createResolver([paneGeneric]) });
  const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
  await connection.send({ type: "sessions", requestId: "list" });
  expect(await sessionList(events, "list")).toHaveLength(3);
  expect(reads).toHaveLength(3);
  // Discovery finished and aborted its scope; the adapter's own signal never fired.
  expect(longLived.signal.aborted).toBe(false);
  for (const read of reads) await expect(read).rejects.toMatchObject({ code: "aborted" });
});
