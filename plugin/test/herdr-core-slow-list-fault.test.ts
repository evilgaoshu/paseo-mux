import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listPaneTargets } from "../server/backend/targets.js";
import { bindingOf } from "../server/binding.js";
import { createHerdrCoreClient, type HerdrCoreClient } from "../server/herdr-core/client.js";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "../server/herdr-core/transport.js";
import { MuxHarnessSession } from "../server/session.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { startFaultInjectingHcServer, type FaultInjectingHcServer } from "./support/socket-backend.js";

const STALL_MS = 6_500;
const FAST_SLO_MS = 500;
const BASE_CONFIG = { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeLiveAgentTerm(overrides: Record<string, unknown> = {}) {
  return {
    address: "t1",
    pid: 500,
    cwd: "/repo",
    state: "live",
    turn: 2,
    reported: true,
    title: "Claude Code",
    labels: { "herdr.space": "sp1", "herdr.tab": "tb1", "paseo.name": "demo-claude" },
    status: { app: "claude-code", state: "idle" },
    foreground: {
      pid: 501,
      name: "claude",
      argv: ["claude", "--resume", "fake-session-1"],
      cwd: "/repo",
    },
    ...overrides,
  };
}

async function measureMs<T>(fn: () => Promise<T>): Promise<{ value: T; elapsedMs: number }> {
  const started = performance.now();
  const value = await fn();
  return { value, elapsedMs: performance.now() - started };
}

function noticeEvents(events: readonly ProviderEvent[]) {
  return events.flatMap((event) => (event.type === "session.notice" ? [event.notice] : []));
}

function timelineTexts(events: readonly ProviderEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type !== "timeline.item") return [];
    const item = event.item;
    return "text" in item && typeof item.text === "string" ? [item.text] : [];
  });
}

async function setupActiveSessionHarness(): Promise<{
  server: FaultInjectingHcServer;
  client: HerdrCoreClient;
  session: MuxHarnessSession;
  transcript: FakeTranscript;
  events: ProviderEvent[];
  sentPrompts: Array<{ terminal: unknown; text: unknown }>;
}> {
  const isolatedDir = await mkdtemp(join(tmpdir(), "hc-slow-list-fault-"));
  cleanups.push(() => rm(isolatedDir, { recursive: true, force: true }));

  const term = makeLiveAgentTerm();
  let turnCounter = 2;
  const sentPrompts: Array<{ terminal: unknown; text: unknown }> = [];

  const server = await startFaultInjectingHcServer(
    (method, params) => {
      if (method === "terminal.list") {
        return { terminals: [term] };
      }
      if (method === "terminal.get") {
        if (params.terminal === "t1") return term;
        throw { kind: "not_found", message: `terminal not found: ${String(params.terminal)}` };
      }
      if (method === "terminal.read") {
        if (params.terminal === "t1") return { text: "claude> ready\n" };
        throw { kind: "not_found", message: `terminal not found: ${String(params.terminal)}` };
      }
      if (method === "terminal.send") {
        if (params.terminal === "t1") {
          sentPrompts.push({ terminal: params.terminal, text: params.text });
          turnCounter += 1;
          return { turn: turnCounter, started: true };
        }
        throw { kind: "not_found", message: `terminal not found: ${String(params.terminal)}` };
      }
      if (method === "server.status") {
        return { version: "0.1.23", live: 1 };
      }
      if (method === "doc.get") {
        return { value: { spaces: [] } };
      }
      throw { kind: "unknown_method", message: method };
    },
    { subscribeTerminals: () => [term] },
  );
  cleanups.push(() => server.close());

  const client = createHerdrCoreClient({
    socketPath: server.socketPath,
    snapshotCacheTtlMs: 0,
    home: isolatedDir,
    env: {},
    stateDir: join(isolatedDir, "hc-state"),
    hookStateDir: join(isolatedDir, "hc-hooks"),
    resolveTty: async () => "/dev/pts/1",
    readProcessInstanceId: async () => "fake-instance",
  });
  cleanups.push(() => client.dispose());

  const transcript = new FakeTranscript();
  transcript.set([
    { id: "u1", kind: "user", text: "initial prompt" },
    { id: "a1", kind: "assistant", text: "initial reply" },
  ]);
  const adapter = makeFakeAdapter(transcript, { id: "claude", nativeKinds: ["claude"] });
  const events: ProviderEvent[] = [];

  const initialAgents = await listPaneTargets((m, p, o) => client.request(m, p, o), { terminalId: "hc:t1" });
  expect(initialAgents).toHaveLength(1);
  const agent = initialAgents[0]!;

  const session = new MuxHarnessSession("sess-slow-list", bindingOf(agent, adapter), {
    adapter,
    listAgents: (signal, terminalId) =>
      listPaneTargets((m, p, o) => client.request(m, p, o), {
        signal,
        ...(terminalId ? { terminalId } : {}),
      }),
    request: (method, params, options) => client.request(method, params, options),
    capabilities: (paneId) => client.capabilities(paneId),
    subscribe: async (subscriptions, options) => client.subscribe(subscriptions, options),
    emit: (event) => events.push(event),
    connectivityNoticeDelayMs: 50,
    connectivityNoticeCooldownMs: 60_000,
  });
  cleanups.push(() => session.close());

  await session.open(BASE_CONFIG, "skip");
  await session.live.reconcile();
  await vi.waitFor(() => expect(server.subscriptionSockets).toHaveLength(1), { interval: 5 });
  expect(session.state.connected).toBe(true);
  expect(session.state.outcome).toBe("active");

  return { server, client, session, transcript, events, sentPrompts };
}

describe("herdr-core slow terminal.list fault injection (PR #179 / Issue #180 Stage 1.4)", () => {
  it(
    "completes terminal.get, terminal.read, terminal.send, and transcript reconcile within 500ms without disconnecting while terminal.list stalls for >= 6s",
    async () => {
      const { server, client, session, transcript, events, sentPrompts } = await setupActiveSessionHarness();

      const priorListCalls = server.calls.filter((c) => c.method === "terminal.list").length;
      server.setFault("terminal.list", { delayMs: STALL_MS });

      let slowListSettled = false;
      const slowListPromise = client.request("agent.list", {}).then(
        (res) => {
          slowListSettled = true;
          return res;
        },
        (err: unknown) => {
          slowListSettled = true;
          return err;
        },
      );

      // Synchronize deterministically on terminal.list entering the >= 6s fault stall on the server.
      const listCall = await server.waitForCall("terminal.list", priorListCalls + 1);

      transcript.append({ id: "u2", kind: "user", text: "ping while list stalled" });
      transcript.append({ id: "a2", kind: "assistant", text: "reconciled under slow list" });

      const [getRes, readRes, sendRes, reconcileRes] = await Promise.all([
        measureMs(() => client.request("agent.get", { target: "hc:t1" })),
        measureMs(() => client.readPane("hc:t1", { source: "visible" })),
        measureMs(() => client.agentPrompt({ target: "hc:t1", text: "fast prompt during stall" })),
        measureMs(() => session.live.reconcile()),
      ]);

      expect(getRes.elapsedMs).toBeLessThan(FAST_SLO_MS);
      expect(readRes.elapsedMs).toBeLessThan(FAST_SLO_MS);
      expect(sendRes.elapsedMs).toBeLessThan(FAST_SLO_MS);
      expect(reconcileRes.elapsedMs).toBeLessThan(FAST_SLO_MS);

      expect(getRes.value.agent.pane_id).toBe("hc:t1");
      expect(readRes.value.read.text).toBe("claude> ready\n");
      expect(sendRes.value.type).toBe("agent_prompted");
      expect(sentPrompts).toEqual([{ terminal: "t1", text: "fast prompt during stall" }]);

      // Transcript reconcile must have delivered the new entries while terminal.list is still stalled.
      expect(timelineTexts(events)).toContain("reconciled under slow list");
      expect(slowListSettled).toBe(false);

      // Active session must remain healthy, connected, and non-degraded.
      expect(session.state.connected).toBe(true);
      expect(session.state.outcome).toBe("active");
      expect(noticeEvents(events)).toEqual([]);

      // Fast RPCs must have executed on a separate UDS socket from the stalled terminal.list call.
      const fastCalls = server.calls.filter(
        (c) => c.method === "terminal.get" || c.method === "terminal.read" || c.method === "terminal.send",
      );
      expect(fastCalls.length).toBeGreaterThanOrEqual(4);
      expect(fastCalls.every((c) => c.connIndex !== listCall.connIndex)).toBe(true);

      // Tear down cleanly so the stalled slow list settles as aborted without waiting 6.5s.
      session.close();
      client.dispose();
      await slowListPromise;
    },
    15_000,
  );

  it(
    "keeps active sessions connected and fast (< 500ms) across the 5s terminal.list timeout and >= 6s server stall drain",
    async () => {
      const { server, client, session, transcript, events, sentPrompts } = await setupActiveSessionHarness();
      const fastConnIndex = server.calls.find((c) => c.method === "terminal.get")!.connIndex;

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const priorListCalls = server.calls.filter((c) => c.method === "terminal.list").length;
      server.setFault("terminal.list", { delayMs: STALL_MS, remaining: 1 });

      const slowListOutcome = client.listPanes().then(
        () => null,
        (err: unknown) => err,
      );
      const stalledListCall = await server.waitForCall("terminal.list", priorListCalls + 1);
      expect(stalledListCall.connIndex).not.toBe(fastConnIndex);

      // Phase A: while terminal.list is stalled before timeout.
      transcript.append({ id: "u2", kind: "user", text: "before timeout" });
      transcript.append({ id: "a2", kind: "assistant", text: "reconciled before timeout" });
      const phaseA = await Promise.all([
        measureMs(() => client.request("agent.get", { target: "hc:t1" })),
        measureMs(() => client.readPane("hc:t1", { source: "visible" })),
        measureMs(() => client.agentPrompt({ target: "hc:t1", text: "phase-a prompt" })),
        measureMs(() => session.live.reconcile()),
      ]);
      for (const op of phaseA) {
        expect(op.elapsedMs).toBeLessThan(FAST_SLO_MS);
      }
      expect(timelineTexts(events)).toContain("reconciled before timeout");
      expect(session.state.connected).toBe(true);
      expect(session.state.outcome).toBe("active");
      expect(noticeEvents(events)).toEqual([]);

      // Phase B: advance past the 5s client timeout while the 6.5s server stall is STILL active.
      await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS + 100);
      const listErr = await slowListOutcome;
      expect(listErr).toBeInstanceOf(Error);
      expect((listErr as Error).message).toBe(
        `herdr-core request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS} ms (terminal.list)`,
      );

      transcript.append({ id: "u3", kind: "user", text: "after list timeout" });
      transcript.append({ id: "a3", kind: "assistant", text: "reconciled after list timeout" });
      const phaseB = await Promise.all([
        measureMs(() => client.request("agent.get", { target: "hc:t1" })),
        measureMs(() => client.readPane("hc:t1", { source: "visible" })),
        measureMs(() => client.agentPrompt({ target: "hc:t1", text: "phase-b prompt" })),
        measureMs(() => session.live.reconcile()),
      ]);
      for (const op of phaseB) {
        expect(op.elapsedMs).toBeLessThan(FAST_SLO_MS);
      }
      expect(timelineTexts(events)).toContain("reconciled after list timeout");
      expect(sentPrompts.map((p) => p.text)).toEqual(["phase-a prompt", "phase-b prompt"]);

      // Active session never disconnected or entered degraded state, even past connectivityNoticeDelayMs.
      expect(session.state.connected).toBe(true);
      expect(session.state.outcome).toBe("active");
      expect(noticeEvents(events)).toEqual([]);

      // Fast lane stayed pinned to its original persistent UDS socket throughout the list timeout.
      const fastLaneConns = new Set(
        server.calls
          .filter((c) => c.method === "terminal.get" || c.method === "terminal.read" || c.method === "terminal.send")
          .map((c) => c.connIndex),
      );
      expect([...fastLaneConns]).toEqual([fastConnIndex]);

      // Phase C: advance past the full 6.5s stall; subsequent terminal.list recovers cleanly on a fresh list socket.
      await vi.advanceTimersByTimeAsync(STALL_MS - DEFAULT_REQUEST_TIMEOUT_MS + 100);
      const recovered = await client.listPanes();
      expect(recovered.panes.map((p) => p.pane_id)).toEqual(["hc:t1"]);
      const recoveredListCall = server.calls.filter((c) => c.method === "terminal.list").at(-1)!;
      expect(recoveredListCall.connIndex).not.toBe(stalledListCall.connIndex);
      expect(recoveredListCall.connIndex).not.toBe(fastConnIndex);
      expect(session.state.connected).toBe(true);
      expect(session.state.outcome).toBe("active");
      expect(noticeEvents(events)).toEqual([]);
    },
    15_000,
  );

  it(
    "completes targeted session reconcile and fast operations with zero terminal.list calls when terminal.list stalls for >= 6s",
    async () => {
      const { server, client, session, transcript, events } = await setupActiveSessionHarness();

      server.setFault("terminal.list", { delayMs: STALL_MS });
      transcript.append({ id: "u2", kind: "user", text: "targeted check" });
      transcript.append({ id: "a2", kind: "assistant", text: "targeted reply" });

      const [targetedList, agentGet, paneRead, promptRes, reconcileRes] = await Promise.all([
        measureMs(() => client.request("agent.list", { terminal_id: "hc:t1" })),
        measureMs(() => client.request("agent.get", { target: "hc:t1" })),
        measureMs(() => client.readPane("hc:t1", { source: "visible" })),
        measureMs(() => client.agentPrompt({ target: "hc:t1", text: "targeted prompt" })),
        measureMs(() => session.live.reconcile()),
      ]);

      expect(targetedList.elapsedMs).toBeLessThan(FAST_SLO_MS);
      expect(agentGet.elapsedMs).toBeLessThan(FAST_SLO_MS);
      expect(paneRead.elapsedMs).toBeLessThan(FAST_SLO_MS);
      expect(promptRes.elapsedMs).toBeLessThan(FAST_SLO_MS);
      expect(reconcileRes.elapsedMs).toBeLessThan(FAST_SLO_MS);

      expect(targetedList.value.agents.map((a) => a.pane_id)).toEqual(["hc:t1"]);
      expect(agentGet.value.agent.pane_id).toBe("hc:t1");
      expect(paneRead.value.read.text).toBe("claude> ready\n");
      expect(promptRes.value.type).toBe("agent_prompted");
      expect(timelineTexts(events)).toContain("targeted reply");

      expect(server.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);
      expect(session.state.connected).toBe(true);
      expect(session.state.outcome).toBe("active");
      expect(noticeEvents(events)).toEqual([]);
    },
    15_000,
  );
});
