import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderPrompt,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import {
  ProcessInstanceError,
  processInstanceId,
  readLiveLocalProcess,
  type ProcessIdentityDeps,
} from "../server/backend/process-instance.js";
import type { AgentInfo, PaneProcessIdentityResult, PaneProcessInfo } from "../server/backend/protocol.js";
import { PsTableCache, type PsTableCacheLike } from "../server/backend/ps-table-cache.js";
import { BackendError, InputValidationFreezeError, type BackendSubscription } from "../server/backend/types.js";
import { bindingOf, type Binding } from "../server/binding.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { inspectPiInput } from "../server/harness/pi/input.js";
import type { HarnessAdapter, PaneObservation } from "../server/harness/types.js";
import type { LaunchResult } from "../server/launch.js";
import { MuxHarnessSession } from "../server/session.js";
import { pendingBinding } from "../server/session-types.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeApprovals, FakeConfig, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const REMOTE_CAPABLE: BackendCapabilities = {
  closePane: false,
  processIdentity: { local: true, remote: true },
  guardedWrite: "best-effort",
  terminalAttach: false,
  ansiScreenRead: false,
};

const LOCAL_ONLY_CAPABLE: BackendCapabilities = {
  closePane: false,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: false,
  ansiScreenRead: false,
};

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function emptySub(): BackendSubscription {
  return {
    [Symbol.asyncIterator]: async function* () {},
    close() {},
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: "fake",
    name: "demo",
    agent_status: "idle",
    agent_session: { source: "hc:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function makeLaunch(agent: AgentInfo): LaunchResult {
  return {
    agentName: agent.name ?? "demo",
    terminalId: agent.terminal_id,
    paneId: agent.pane_id,
    tabId: agent.tab_id,
    workspaceId: agent.workspace_id,
    createdWorkspace: false,
    cwd: agent.cwd ?? "/work",
    sessionRef: agent.agent_session
      ? { kind: agent.agent_session.kind, value: agent.agent_session.value }
      : null,
  };
}

function makePrompt(id: string, text = "hello"): ProviderPrompt {
  return {
    clientMessageId: id,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

const noticesOf = (events: readonly ProviderEvent[]) =>
  events.flatMap((e) => (e.type === "session.notice" ? [e.notice] : []));

const promptResultsOf = (events: readonly ProviderEvent[], clientMessageId?: string) =>
  events.flatMap((e) =>
    e.type === "session.prompt_result" && (!clientMessageId || e.clientMessageId === clientMessageId)
      ? [e]
      : [],
  );

type OpenPath = "reopen" | "import" | "bind" | "create";
type TimeoutPoint = "listAgents" | "pane.process_info" | "pane.process_identity" | "inspectInput";

const OPEN_PATHS: readonly OpenPath[] = ["reopen", "import", "bind", "create"];
const TIMEOUT_POINTS: readonly TimeoutPoint[] = [
  "listAgents",
  "pane.process_info",
  "pane.process_identity",
  "inspectInput",
];

// ---------------------------------------------------------------------------
// 1. 4 open paths × 4 transient timeout points
// ---------------------------------------------------------------------------

describe("P0-4 (#271): open() transient timeouts keep session active + disconnected and recover cleanly", () => {
  describe.each(OPEN_PATHS)("open path: %s", (openPath) => {
    it.each(TIMEOUT_POINTS)(
      "does not freeze on %s timeout, skips initialRead/initialPoll, rejects prompts with 0 writes, and completes setup on recovery",
      async (timeoutPoint) => {
        const agent = makeAgent();
        const store = new FakeTranscript();
        store.set([
          { id: "u1", kind: "user", text: "previous question" },
          { id: "a1", kind: "assistant", text: "previous answer" },
        ]);
        const liveConfig = new FakeConfig();
        const liveApprovals = new FakeApprovals();
        const baseAdapter = makeFakeAdapter(store, { config: liveConfig, approvals: liveApprovals });

        let failOnce = true;
        const timeoutErr = (): Error => {
          if (timeoutPoint === "listAgents") {
            return new BackendError("timeout", "herdr-core request timed out after 5000 ms (terminal.list)");
          }
          if (timeoutPoint === "pane.process_info") {
            return Object.assign(new Error("pane.process_info ETIMEDOUT"), { code: "ETIMEDOUT" });
          }
          if (timeoutPoint === "pane.process_identity") {
            return new BackendError("timeout", "pane.process_identity timed out");
          }
          return new Error("Pi input companion reply timed out.");
        };

        let listCalls = 0;
        let procInfoCalls = 0;
        let procIdentityCalls = 0;
        let inspectCalls = 0;
        const writes: Array<{ method: string; params?: Record<string, unknown> }> = [];
        let submitCalls = 0;

        const baseSubmit = baseAdapter.submitPrompt;
        const adapter: HarnessAdapter = {
          ...baseAdapter,
          inspectInput: async ({ pid }) => {
            inspectCalls += 1;
            if (timeoutPoint === "inspectInput" && failOnce) {
              failOnce = false;
              throw timeoutErr();
            }
            return { pid, instanceId: "100@boot" };
          },
          submitPrompt: async (target, text, ctx) => {
            submitCalls += 1;
            return baseSubmit(target, text, ctx);
          },
        };

        const initialBinding: Binding =
          openPath === "create"
            ? pendingBinding(adapter, "/work")
            : {
                ...bindingOf(agent, adapter),
                ...(openPath === "reopen"
                  ? { occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "100@boot" } }
                  : {}),
              };

        const events: ProviderEvent[] = [];
        const session = new MuxHarnessSession(`sess-${openPath}-${timeoutPoint}`, initialBinding, {
          adapter,
          capabilities: () => REMOTE_CAPABLE,
          listAgents: async () => {
            listCalls += 1;
            if (timeoutPoint === "listAgents" && failOnce) {
              failOnce = false;
              throw timeoutErr();
            }
            return [structuredClone(agent)];
          },
          request: mockBackendRequest(async (method, params) => {
            if (method === "pane.process_info") {
              procInfoCalls += 1;
              if (timeoutPoint === "pane.process_info" && failOnce) {
                failOnce = false;
                throw timeoutErr();
              }
              return {
                type: "pane_process_info",
                process_info: {
                  pane_id: agent.pane_id,
                  foreground_process_group_id: 100,
                  tty: "/dev/pts/1",
                  foreground_processes: [{ pid: 100, name: "fake" }],
                },
              };
            }
            if (method === "pane.process_identity") {
              procIdentityCalls += 1;
              if (timeoutPoint === "pane.process_identity" && failOnce) {
                failOnce = false;
                throw timeoutErr();
              }
              return {
                type: "pane_process_identity",
                supported: true,
                remote: false,
                host: null,
                pid: 100,
                instanceId: "100@boot",
                tty: "/dev/pts/1",
              } satisfies PaneProcessIdentityResult;
            }
            if (method === "agent.prompt" || method === "pane.send_text" || method === "pane.send_keys") {
              writes.push({ method, params: params as Record<string, unknown> | undefined });
              return { type: "agent_prompted", agent };
            }
            return { type: "ok" };
          }),
          subscribe: async () => emptySub(),
          emit: (event) => events.push(ProviderEventSchema.parse(event)),
          launch: async () => makeLaunch(agent),
          bindHistoryDelayMs: 60_000,
          connectivityNoticeDelayMs: 60_000,
        });
        cleanups.push(() => session.close());

        if (openPath === "create") {
          await session.create(BASE_CONFIG, "skip", "req-open");
        } else if (openPath === "bind") {
          await session.bind(BASE_CONFIG, "req-open");
        } else {
          await session.open(BASE_CONFIG, "replay", "req-open");
        }

        // Confirm the targeted timeout point was actually exercised during open.
        if (timeoutPoint === "listAgents") expect(listCalls).toBeGreaterThanOrEqual(1);
        if (timeoutPoint === "pane.process_info") expect(procInfoCalls).toBe(1);
        if (timeoutPoint === "pane.process_identity") expect(procIdentityCalls).toBe(1);
        if (timeoutPoint === "inspectInput") expect(inspectCalls).toBe(1);

        // Must NOT freeze read-only; stays active + disconnected.
        expect(session.state.outcome).toBe("active");
        expect(session.state.connected).toBe(false);
        expect(noticesOf(events).filter((n) => n.id === "history-or-agent-unavailable")).toEqual([]);

        // Exact event order: session.opened is first, session.ready is emitted.
        expect(events[0]?.type).toBe("session.opened");
        const openedIdx = events.findIndex((e) => e.type === "session.opened");
        const readyIdx = events.findIndex((e) => e.type === "session.ready");
        expect(readyIdx).toBeGreaterThan(openedIdx);

        // Unvalidated open must NOT poll live config or approvals.
        expect(liveConfig.reads).toBe(0);
        expect(liveApprovals.snapshotCalls).toEqual([]);

        // Prompt while disconnected fails with not_written and performs ZERO writes.
        await session.prompt(makePrompt("p-while-down", "do not send"));
        expect(promptResultsOf(events, "p-while-down")).toMatchObject([
          {
            clientMessageId: "p-while-down",
            result: { type: "failed", error: { code: "not_written" } },
          },
        ]);
        expect(submitCalls).toBe(0);
        expect(writes).toEqual([]);

        // Recovery on reconcile completes initial validation, config read, approvals poll, and unlocks prompts.
        await session.live.reconcile();
        expect(session.state.outcome).toBe("active");
        expect(session.state.connected).toBe(true);
        expect(session.state.binding.occupant).toEqual({
          pid: 100,
          tty: "/dev/pts/1",
          instanceId: "100@boot",
        });
        expect(liveConfig.reads).toBe(1);
        await vi.waitFor(() => expect(liveApprovals.snapshotCalls.length).toBeGreaterThanOrEqual(1));

        // Prompt now succeeds and writes to the backend.
        await session.prompt(makePrompt("p-after-recovery", "now send"));
        expect(promptResultsOf(events, "p-after-recovery")).toMatchObject([
          { clientMessageId: "p-after-recovery", result: { type: "turn" } },
        ]);
        expect(submitCalls).toBe(1);
        expect(writes).toHaveLength(1);
        expect(writes[0]?.method).toBe("agent.prompt");
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 2. First-recovery routesNewWork check
// ---------------------------------------------------------------------------

describe("first-recovery routesNewWork check after transient open failure", () => {
  it.each(["import", "bind"] as const)(
    "%s: freezes with 'This pane is handled by another provider' when routesNewWork returns false on first recovery",
    async (mode) => {
      const agent = makeAgent({ agent: "other" });
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hi" }]);
      const adapter = makeFakeAdapter(store, { nativeKinds: "any" });
      let failOnce = true;
      const events: ProviderEvent[] = [];

      const session = new MuxHarnessSession(`sess-routes-${mode}`, bindingOf(agent, adapter), {
        adapter,
        routesNewWork: () => false,
        listAgents: async () => {
          if (failOnce) {
            failOnce = false;
            throw new BackendError("timeout", "terminal.list timed out");
          }
          return [structuredClone(agent)];
        },
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: agent.pane_id,
                foreground_process_group_id: 100,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 100, name: "other" }],
              },
            };
          }
          return { type: "ok" };
        }),
        subscribe: async () => emptySub(),
        emit: (event) => events.push(ProviderEventSchema.parse(event)),
        bindHistoryDelayMs: 60_000,
      });
      cleanups.push(() => session.close());

      if (mode === "bind") await session.bind(BASE_CONFIG, "req-bind");
      else await session.open(BASE_CONFIG, "replay", "req-import");

      expect(session.state.outcome).toBe("active");
      expect(session.state.connected).toBe(false);
      expect(session.state.binding.occupant).toBeUndefined();

      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(noticesOf(events)).toContainEqual(
        expect.objectContaining({
          id: "history-or-agent-unavailable",
          title: "This pane is handled by another provider",
        }),
      );
    },
  );
});

// ---------------------------------------------------------------------------
// 3. Pane-bound (generic) adapter transient open failure & deferred reader
// ---------------------------------------------------------------------------

describe("pane-bound (generic) adapter transient open failure", () => {
  it("stays active + disconnected without 'History unavailable', attaches pane reader on recovery, emits initial screen, and allows prompts", async () => {
    const agent = makeAgent({ agent: "opencode", agent_session: null });
    let failOnce = true;
    const screens = new Map<string, string>([["hc:t1", "initial generic screen"]]);
    const readerSeen: Array<string | null> = [];
    const writes: string[] = [];

    const adapter = makeFakeAdapter(new FakeTranscript(), {
      binding: "pane",
      nativeKinds: "any",
      turnEvidence: "status",
      paneReader: (observation: PaneObservation) => {
        const pid = observation.paneId();
        readerSeen.push(pid);
        return pid ? (screens.get(pid) ?? "") : "";
      },
    });
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("sess-pane-transient", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => {
        if (failOnce) {
          failOnce = false;
          throw new BackendError("timeout", "terminal.list timed out");
        }
        return [structuredClone(agent)];
      },
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t1",
              foreground_process_group_id: 200,
              tty: "/dev/pts/2",
              foreground_processes: [{ pid: 200, name: "opencode" }],
            },
          };
        }
        if (method === "agent.prompt") {
          writes.push(method);
          return { type: "agent_prompted", agent };
        }
        return { type: "ok" };
      }),
      subscribe: async () => emptySub(),
      emit: (event) => events.push(ProviderEventSchema.parse(event)),
      connectivityNoticeDelayMs: 60_000,
    });
    cleanups.push(() => session.close());

    await session.open(BASE_CONFIG, "replay", "req-pane");

    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(session.state.reader).toBeNull();
    expect(noticesOf(events).filter((n) => n.id === "history-or-agent-unavailable")).toEqual([]);
    expect(events[0]?.type).toBe("session.opened");
    expect(events.some((e) => e.type === "session.ready")).toBe(true);

    // Prompt while disconnected fails not_written with 0 writes.
    await session.prompt(makePrompt("p-pane-down", "blocked"));
    expect(promptResultsOf(events, "p-pane-down")).toMatchObject([
      { clientMessageId: "p-pane-down", result: { type: "failed", error: { code: "not_written" } } },
    ]);
    expect(writes).toEqual([]);

    // Recovery attaches the deferred pane reader, reads & emits the initial screen, and allows prompts.
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.reader).not.toBeNull();
    expect(readerSeen).toContain("hc:t1");
    expect(
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          "text" in e.item &&
          e.item.text === "initial generic screen",
      ),
    ).toBe(true);

    await session.prompt(makePrompt("p-pane-up", "hello generic"));
    expect(promptResultsOf(events, "p-pane-up")).toMatchObject([
      { clientMessageId: "p-pane-up", result: { type: "turn" } },
    ]);
    expect(writes).toEqual(["agent.prompt"]);
  });

  it("freezes 'History unavailable' on recovery if a validated pane-bound adapter still returns null from resolveTranscript", async () => {
    const agent = makeAgent({ agent: "opencode", agent_session: null });
    let failOnce = true;
    const baseAdapter = makeFakeAdapter(new FakeTranscript(), {
      binding: "pane",
      nativeKinds: "any",
      turnEvidence: "status",
    });
    const adapter: HarnessAdapter = {
      ...baseAdapter,
      resolveTranscript: async () => null,
    };
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("sess-pane-null-locator", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => {
        if (failOnce) {
          failOnce = false;
          throw new BackendError("timeout", "terminal.list timed out");
        }
        return [structuredClone(agent)];
      },
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t1",
              foreground_process_group_id: 200,
              tty: "/dev/pts/2",
              foreground_processes: [{ pid: 200, name: "opencode" }],
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: async () => emptySub(),
      emit: (event) => events.push(ProviderEventSchema.parse(event)),
      connectivityNoticeDelayMs: 60_000,
    });
    cleanups.push(() => session.close());

    await session.open(BASE_CONFIG, "replay", "req-pane-null");
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);

    await session.live.reconcile();
    expect(session.state.outcome).toBe("readonly");
    expect(noticesOf(events)).toContainEqual(
      expect.objectContaining({
        id: "history-or-agent-unavailable",
        title: "History unavailable",
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Persistent failure across open() and multiple reconcile retries
// ---------------------------------------------------------------------------

describe("persistent transient failure never freezes and emits connectivity notice", () => {
  it("stays active + disconnected across open() and repeated reconcile timeouts, emitting one Disconnected notice", async () => {
    vi.useFakeTimers();
    const agent = makeAgent({ terminal_id: "hc:t9", pane_id: "hc:t9" });
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter = makeFakeAdapter(store);
    const events: ProviderEvent[] = [];
    let listCalls = 0;

    const session = new MuxHarnessSession("sess-persistent-down", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => {
        listCalls += 1;
        throw new Error("herdr-core request timed out after 5000 ms (terminal.list)");
      },
      request: mockBackendRequest(async () => {
        throw new Error("unreachable");
      }),
      subscribe: async () => emptySub(),
      emit: (event) => events.push(ProviderEventSchema.parse(event)),
      connectivityNoticeDelayMs: 5_000,
    });
    cleanups.push(() => session.close());

    await session.open(BASE_CONFIG, "skip", "req-down");
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(noticesOf(events).filter((n) => n.id === "connectivity")).toEqual([]);

    // Past the 5s grace period -> emits connectivity notice.
    await vi.advanceTimersByTimeAsync(5_100);
    const connNotices = noticesOf(events).filter((n) => n.id === "connectivity");
    expect(connNotices).toHaveLength(1);
    expect(connNotices[0]!.title).toMatch(/^Disconnected from /);
    expect(connNotices[0]!.title).toBe("Disconnected from herdr-core");

    // Advance across multiple 10s disconnected retry cycles (30s+).
    const callsBeforeRetries = listCalls;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(listCalls).toBeGreaterThanOrEqual(callsBeforeRetries + 3);
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(noticesOf(events).filter((n) => n.id === "history-or-agent-unavailable")).toEqual([]);
    // Still only one active connectivity notice (no duplicates).
    expect(noticesOf(events).filter((n) => n.id === "connectivity")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 5. Counterexamples: genuine replacements, mismatches, and real Pi UDS tests
// ---------------------------------------------------------------------------

describe("counterexamples that MUST still freeze vs real Pi UDS socket timeout", () => {
  function makeOccupiedRig(options: {
    agent?: AgentInfo;
    adapter?: HarnessAdapter;
    procInfo?: () => PaneProcessInfo;
    procIdentity?: () => PaneProcessIdentityResult;
    capabilities?: () => BackendCapabilities;
    occupant?: Binding["occupant"];
  } = {}) {
    const agent = options.agent ?? makeAgent();
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter = options.adapter ?? makeFakeAdapter(store);
    const binding: Binding = {
      ...bindingOf(agent, adapter),
      ...(options.occupant !== undefined ? { occupant: options.occupant } : {}),
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-counter", binding, {
      adapter,
      capabilities: options.capabilities,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: options.procInfo
              ? options.procInfo()
              : {
                  pane_id: agent.pane_id,
                  foreground_process_group_id: 100,
                  tty: "/dev/pts/1",
                  foreground_processes: [{ pid: 100, name: "fake" }],
                },
          };
        }
        if (method === "pane.process_identity" && options.procIdentity) {
          return options.procIdentity();
        }
        return { type: "ok" };
      }),
      subscribe: async () => emptySub(),
      emit: (event) => events.push(ProviderEventSchema.parse(event)),
    });
    cleanups.push(() => session.close());
    return { session, events, agent };
  }

  it("freezes 'The bound agent was replaced' when foreground PID actually changed", async () => {
    const { session, events } = makeOccupiedRig({
      occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "fake-instance" },
      procInfo: () => ({
        pane_id: "hc:t1",
        foreground_process_group_id: 999,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: 999, name: "fake" }],
      }),
    });
    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("readonly");
    expect(noticesOf(events)).toContainEqual(
      expect.objectContaining({ id: "history-or-agent-unavailable", title: "The bound agent was replaced" }),
    );
  });

  it("freezes 'The bound agent was replaced' when processInstanceId (start time) changed under the same PID", async () => {
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      inspectInput: async ({ pid }) => ({ pid, instanceId: "100@newer-start-time" }),
    };
    const { session, events } = makeOccupiedRig({
      adapter,
      occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "100@older-start-time" },
    });
    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("readonly");
    expect(noticesOf(events)).toContainEqual(
      expect.objectContaining({ id: "history-or-agent-unavailable", title: "The bound agent was replaced" }),
    );
  });

  it("freezes 'The bound agent was replaced' when foreground became another program (shell / non-occupant)", async () => {
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      isOccupant: (proc) => proc.foreground_processes.some((p) => p.name === "fake"),
    };
    const { session, events } = makeOccupiedRig({
      adapter,
      occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "fake-instance" },
      procInfo: () => ({
        pane_id: "hc:t1",
        foreground_process_group_id: 100,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
      }),
    });
    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("readonly");
    expect(noticesOf(events)).toContainEqual(
      expect.objectContaining({ id: "history-or-agent-unavailable", title: "The bound agent was replaced" }),
    );
  });

  it("freezes 'The native session changed' when native session ref changed", async () => {
    const liveAgent = makeAgent({
      agent_session: { source: "hc:fake", agent: "fake", kind: "id", value: "fake-session-2" },
    });
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter = makeFakeAdapter(store);
    const oldBinding = bindingOf(makeAgent(), adapter);
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-ref-change", oldBinding, {
      adapter,
      listAgents: async () => [liveAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "hc:t1",
          foreground_process_group_id: 100,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 100, name: "fake" }],
        },
      })),
      subscribe: async () => emptySub(),
      emit: (event) => events.push(ProviderEventSchema.parse(event)),
    });
    cleanups.push(() => session.close());

    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("readonly");
    expect(noticesOf(events)).toContainEqual(
      expect.objectContaining({ id: "history-or-agent-unavailable", title: "The native session changed" }),
    );
  });

  it("freezes 'Remote pane cannot be validated locally' when remote backend reports supported: false", async () => {
    const remoteAgent = makeAgent({ terminal_id: "hc:remote-box/t1", pane_id: "hc:remote-box/t1" });
    const { session, events } = makeOccupiedRig({
      agent: remoteAgent,
      capabilities: () => LOCAL_ONLY_CAPABLE,
      procIdentity: () => ({
        type: "pane_process_identity",
        supported: false,
        remote: true,
        host: "remote-box",
        pid: 100,
        instanceId: null,
        tty: null,
        reason: "Remote process identity unsupported",
      }),
    });
    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("readonly");
    expect(noticesOf(events)).toContainEqual(
      expect.objectContaining({
        id: "history-or-agent-unavailable",
        title: "Remote pane cannot be validated locally",
      }),
    );
  });

  async function startMockCompanionSocket(
    pid: number,
    onRequest: (req: Record<string, unknown>, socket: Socket) => void,
  ): Promise<{ base: string }> {
    // Keep path short for macOS sun_path limit (~104 bytes).
    const base = await mkdtemp(join("/tmp", "pmx-tff-"));
    const dir = join(base, `pi-input-${pid}`);
    await mkdir(dir, { mode: 0o700, recursive: true });
    await chmod(dir, 0o700);
    const sockPath = join(dir, "sock");
    const openSockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
      socket.on("error", () => {});
      socket.setEncoding("utf8");
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        onRequest(JSON.parse(line) as Record<string, unknown>, socket);
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    await chmod(sockPath, 0o600);
    cleanups.push(async () => {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(base, { recursive: true, force: true });
    });
    return { base };
  }

  it("freezes 'Input companion unavailable' on Pi companion version/hash mismatch on BOTH open() and reconcile()", async () => {
    const pid = process.pid;
    const ref = { kind: "path" as const, value: "/work/pi-session.jsonl" };
    const { base } = await startMockCompanionSocket(pid, (req, socket) => {
      socket.write(
        `${JSON.stringify({
          v: 1,
          nonce: req.nonce,
          pid,
          instanceId: "old.1",
          companionSha256: "0".repeat(64),
          type: "inspected",
          mode: "tui",
          sessionFile: ref.value,
          idle: true,
          leafId: null,
        })}\n`,
      );
    });

    // Verify real inspectPiInput throws InputValidationFreezeError("companion_incompatible", "Input companion unavailable", ...).
    const directErr = await inspectPiInput(pid, ref, undefined, {
      socketBases: [base],
      processIdentity: async (p) => `${p}@boot`,
      timeoutMs: 500,
    }).catch((e: unknown) => e);
    expect(directErr).toBeInstanceOf(InputValidationFreezeError);
    expect(directErr).toMatchObject({
      reason: "companion_incompatible",
      title: "Input companion unavailable",
      message: expect.stringMatching(/differs from this plugin's version/),
    });

    // (a) Mismatch on open() freezes immediately with "Input companion unavailable".
    {
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hi" }]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(store),
        inspectInput: async ({ pid: targetPid }, signal) => {
          const { instanceId } = await inspectPiInput(targetPid, ref, signal, {
            socketBases: [base],
            processIdentity: async (p) => `${p}@boot`,
            timeoutMs: 500,
          });
          return { pid: targetPid, instanceId };
        },
      };
      const { session, events } = makeOccupiedRig({
        adapter,
        procInfo: () => ({
          pane_id: "hc:t1",
          foreground_process_group_id: pid,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid, name: "fake" }],
        }),
      });
      await session.open(BASE_CONFIG, "skip");
      expect(session.state.outcome).toBe("readonly");
      expect(noticesOf(events)).toContainEqual(
        expect.objectContaining({
          id: "history-or-agent-unavailable",
          title: "Input companion unavailable",
          description: expect.stringMatching(/differs from this plugin's version/),
        }),
      );
    }

    // (b) Mismatch appearing later on reconcile() ALSO freezes with "Input companion unavailable".
    {
      let useMismatchedSocket = false;
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hi" }]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(store),
        inspectInput: async ({ pid: targetPid }, signal) => {
          if (!useMismatchedSocket) return { pid: targetPid, instanceId: `${targetPid}@boot|ok` };
          const { instanceId } = await inspectPiInput(targetPid, ref, signal, {
            socketBases: [base],
            processIdentity: async (p) => `${p}@boot`,
            timeoutMs: 500,
          });
          return { pid: targetPid, instanceId };
        },
      };
      const { session, events } = makeOccupiedRig({
        adapter,
        procInfo: () => ({
          pane_id: "hc:t1",
          foreground_process_group_id: pid,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid, name: "fake" }],
        }),
      });
      await session.open(BASE_CONFIG, "skip");
      expect(session.state.outcome).toBe("active");
      expect(session.state.connected).toBe(true);

      useMismatchedSocket = true;
      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(noticesOf(events)).toContainEqual(
        expect.objectContaining({
          id: "history-or-agent-unavailable",
          title: "Input companion unavailable",
        }),
      );
    }
  });

  it("does NOT freeze when a real Pi companion UDS socket accepts and delays past timeoutMs during open()", async () => {
    const pid = process.pid;
    const ref = { kind: "path" as const, value: "/work/pi-timeout-session.jsonl" };
    let delayFirst = true;
    const delayedTimers: ReturnType<typeof setTimeout>[] = [];

    const { base } = await startMockCompanionSocket(pid, (_req, socket) => {
      if (delayFirst) {
        delayFirst = false;
        // Hold the socket open without replying past the 60ms client timeout.
        const t = setTimeout(() => socket.destroy(), 5_000);
        delayedTimers.push(t);
        return;
      }
      // Second call would reply if needed (not needed to prove non-freeze, but verifies clean error type).
      socket.destroy();
    });
    cleanups.push(() => {
      for (const t of delayedTimers) clearTimeout(t);
    });

    // Direct inspectPiInput on slow UDS socket throws a plain transient Error (NOT InputValidationFreezeError).
    const directErr = await inspectPiInput(pid, ref, undefined, {
      socketBases: [base],
      processIdentity: async (p) => `${p}@boot`,
      timeoutMs: 60,
    }).catch((e: unknown) => e);
    expect(directErr).toBeInstanceOf(Error);
    expect(directErr).not.toBeInstanceOf(InputValidationFreezeError);
    expect((directErr as Error).message).toMatch(/timed out/i);

    // Same slow UDS socket inside MuxHarnessSession.open() stays active + connected=false (NEVER freezes!).
    delayFirst = true;
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      inspectInput: async ({ pid: targetPid }, signal) => {
        const { instanceId } = await inspectPiInput(targetPid, ref, signal, {
          socketBases: [base],
          processIdentity: async (p) => `${p}@boot`,
          timeoutMs: 60,
        });
        return { pid: targetPid, instanceId };
      },
    };
    const { session, events } = makeOccupiedRig({
      adapter,
      procInfo: () => ({
        pane_id: "hc:t1",
        foreground_process_group_id: pid,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid, name: "fake" }],
      }),
    });

    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(noticesOf(events).filter((n) => n.id === "history-or-agent-unavailable")).toEqual([]);
  });

  it("piAdapter.inspectInput throws InputValidationFreezeError on outdated companion via XDG_RUNTIME_DIR", async () => {
    const pid = process.pid;
    const prevXdg = process.env.XDG_RUNTIME_DIR;
    const { base } = await startMockCompanionSocket(pid, (req, socket) => {
      socket.write(
        `${JSON.stringify({
          v: 1,
          nonce: req.nonce,
          pid,
          instanceId: "old.1",
          generation: 1,
          companionSha256: "deadbeef".repeat(8),
          type: "rejected",
          code: "ref_mismatch",
          message: "The Pi session changed; reconnect before continuing.",
        })}\n`,
      );
    });
    process.env.XDG_RUNTIME_DIR = base;
    cleanups.push(() => {
      if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = prevXdg;
    });

    const err = await piAdapter
      .inspectInput(
        {
          pid,
          ref: null,
          pane: {
            paneId: "hc:t1",
            terminalId: "hc:t1",
            process: {
              pane_id: "hc:t1",
              shell_pid: 1,
              foreground_process_group_id: pid,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid, name: "pi", argv0: "pi", argv: ["pi"] }],
            },
          },
        },
        new AbortController().signal,
      )
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InputValidationFreezeError);
    expect(err).toMatchObject({
      reason: "companion_incompatible",
      title: "Input companion unavailable",
      message: expect.stringMatching(/differs from this plugin's version/),
    });
  });
});

// ---------------------------------------------------------------------------
// 6. process-instance.ts error classification
// ---------------------------------------------------------------------------

describe("process-instance.ts ProcessInstanceError classification", () => {
  const linuxDeps = (readImpl: ProcessIdentityDeps["readFile"]): Partial<ProcessIdentityDeps> => ({
    platform: "linux",
    readFile: readImpl,
  });

  it("linux /proc: classifies ENOENT and ESRCH as process_exited, EACCES and malformed stat as probe_failed", async () => {
    for (const errno of ["ENOENT", "ESRCH"] as const) {
      const err = await processInstanceId(
        42,
        linuxDeps(async () => {
          throw Object.assign(new Error(`${errno}: /proc/42/stat`), { code: errno });
        }),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProcessInstanceError);
      expect(err).toMatchObject({ code: "process_exited" });

      const liveErr = await readLiveLocalProcess(
        42,
        linuxDeps(async () => {
          throw Object.assign(new Error(`${errno}: /proc/42/stat`), { code: errno });
        }),
      ).catch((e: unknown) => e);
      expect(liveErr).toBeInstanceOf(ProcessInstanceError);
      expect(liveErr).toMatchObject({ code: "process_exited" });
    }

    const eaccesErr = await processInstanceId(
      42,
      linuxDeps(async () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }),
    ).catch((e: unknown) => e);
    expect(eaccesErr).toBeInstanceOf(ProcessInstanceError);
    expect(eaccesErr).toMatchObject({ code: "probe_failed" });

    const malformedErr = await processInstanceId(
      42,
      linuxDeps(async () => "42 (node) S 1 2 3\n"),
    ).catch((e: unknown) => e);
    expect(malformedErr).toBeInstanceOf(ProcessInstanceError);
    expect(malformedErr).toMatchObject({ code: "probe_failed" });

    const malformedLive = await readLiveLocalProcess(
      42,
      linuxDeps(async (path) => (path.endsWith("/stat") ? "42 (node) S 1 2 3\n" : "node\0")),
    ).catch((e: unknown) => e);
    expect(malformedLive).toBeInstanceOf(ProcessInstanceError);
    expect(malformedLive).toMatchObject({ code: "probe_failed" });
  });

  it("darwin/macOS: classifies processAlive=false as process_exited and ps timeout / scan failure / alive error as probe_failed", async () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    const populatedCache: PsTableCacheLike = {
      get: async () => ({
        fromCache: true,
        table: {
          byPid: new Map(),
          byPgrp: new Map(),
          byTty: new Map(),
          lstartByPid: new Map([[105, lstart]]),
          allByPid: new Map(),
          childrenByPpid: new Map(),
          at: 1_000,
        },
      }),
    };

    // Cached entry whose process exited -> process_exited
    const exitedCached = await processInstanceId(105, {
      platform: "darwin",
      psTableCache: populatedCache,
      processAlive: () => false,
    }).catch((e: unknown) => e);
    expect(exitedCached).toBeInstanceOf(ProcessInstanceError);
    expect(exitedCached).toMatchObject({ code: "process_exited", message: expect.stringMatching(/no longer running/) });

    // Per-pid ps non-zero exit when processAlive() is false -> process_exited
    const exitedPerPid = await processInstanceId(105, {
      platform: "darwin",
      execFile: async () => {
        throw new Error("ps exited 1");
      },
      processAlive: () => false,
    }).catch((e: unknown) => e);
    expect(exitedPerPid).toBeInstanceOf(ProcessInstanceError);
    expect(exitedPerPid).toMatchObject({ code: "process_exited", message: expect.stringMatching(/ps exited 1/) });

    // Per-pid ps timeout (killed/ETIMEDOUT) even if processAlive returns false -> probe_failed
    const timeoutErr = await processInstanceId(105, {
      platform: "darwin",
      execFile: async () => {
        throw Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM", code: "ETIMEDOUT" });
      },
      processAlive: () => false,
    }).catch((e: unknown) => e);
    expect(timeoutErr).toBeInstanceOf(ProcessInstanceError);
    expect(timeoutErr).toMatchObject({ code: "probe_failed" });

    // Per-pid ps failure while process is alive -> probe_failed
    const alivePsErr = await processInstanceId(105, {
      platform: "darwin",
      execFile: async () => {
        throw new Error("ps exited 1");
      },
      processAlive: () => true,
    }).catch((e: unknown) => e);
    expect(alivePsErr).toBeInstanceOf(ProcessInstanceError);
    expect(alivePsErr).toMatchObject({ code: "probe_failed" });

    // Failed ps table scan with no fallback execFile -> probe_failed
    const failingCache = new PsTableCache({
      execFile: async () => {
        throw new Error("ps failed");
      },
      now: () => 1_000,
    });
    const scanErr = await processInstanceId(105, {
      platform: "darwin",
      psTableCache: failingCache,
      processAlive: () => true,
    }).catch((e: unknown) => e);
    expect(scanErr).toBeInstanceOf(ProcessInstanceError);
    expect(scanErr).toMatchObject({ code: "probe_failed", message: expect.stringMatching(/ps table scan failed/) });

    // Invalid pid & win32 unsupported
    const badPid = await processInstanceId(0, { platform: "darwin" }).catch((e: unknown) => e);
    expect(badPid).toBeInstanceOf(ProcessInstanceError);
    expect(badPid).toMatchObject({ code: "invalid_pid" });

    const winErr = await readLiveLocalProcess(42, { platform: "win32" }).catch((e: unknown) => e);
    expect(winErr).toBeInstanceOf(ProcessInstanceError);
    expect(winErr).toMatchObject({ code: "unsupported" });
  });
});
