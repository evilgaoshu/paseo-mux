import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { MuxHarnessSession } from "../server/session.js";
import { buildMuxAgentMetadata } from "../server/session-types.js";
import { createMuxProvider } from "../server/provider.js";
import { bindingOf, persistenceOf, type Binding } from "../server/binding.js";
import type { AgentInfo, PaneProcessIdentityResult } from "../server/backend/protocol.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { supportsConfigure, supportsConfigureModel, supportsConfigureThinking, supportsLiveReadConfig } from "../server/config.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import type { AgentMetadataPatch, PaseoSessionApi } from "../server/host.js";
import { MUX_BIND_OPTION, MUX_METADATA_KEY, MUX_METADATA_VERSION, muxAgentMetadataSchema } from "../shared/contracts.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

const BASE_CONFIG = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "paseo-agent-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: "fake",
    name: "demo",
    agent_status: "idle",
    agent_session: { source: "tmux:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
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

interface FakePaseoControl {
  calls: Array<{ agentId: string; patch: AgentMetadataPatch }>;
  present: boolean;
  includeSetMetadata: boolean;
  error: Error | null;
  throwSync: Error | null;
  gate: Promise<void> | null;
  succeeded: number;
  onCall: (() => void) | null;
  getPaseo: () => PaseoSessionApi | null;
}

function createFakePaseo(): FakePaseoControl {
  const control: FakePaseoControl = {
    calls: [],
    present: true,
    includeSetMetadata: true,
    error: null,
    throwSync: null,
    gate: null,
    succeeded: 0,
    onCall: null,
    getPaseo: () => {
      if (!control.present) return null;
      return {
        agents: {
          ref: (agentId: string) => ({
            respondToPermission: async () => {},
            ...(control.includeSetMetadata
              ? {
                  setMetadata: (patch: AgentMetadataPatch) => {
                    control.calls.push({ agentId, patch });
                    control.onCall?.();
                    if (control.throwSync) throw control.throwSync;
                    const err = control.error;
                    const gate = control.gate;
                    return (async () => {
                      if (gate) await gate;
                      if (err) throw err;
                      control.succeeded++;
                    })();
                  },
                }
              : {}),
          }),
        },
      };
    },
  };
  return control;
}

const sessions: MuxHarnessSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
  vi.restoreAllMocks();
});

async function setupSession(options: {
  agent?: AgentInfo;
  listAgents?: () => Promise<AgentInfo[]>;
  lazySessionRef?: boolean;
  paseo?: FakePaseoControl;
  config?: typeof BASE_CONFIG;
  binding?: Binding;
  open?: boolean;
  metadataRetryBaseMs?: number;
  paneBound?: boolean;
  adapterOverrides?: Partial<HarnessAdapter>;
  capabilities?: (paneId?: string) => BackendCapabilities;
  processIdentity?: PaneProcessIdentityResult;
} = {}) {
  const agent = options.agent ?? makeAgent();
  const store = new FakeTranscript();
  store.set([
    { id: "u1", kind: "user", text: "hi" },
    { id: "a1", kind: "assistant", text: "hello" },
  ]);
  const baseAdapter = makeFakeAdapter(store, options.paneBound ? { binding: "pane" } : {});
  const adapter: HarnessAdapter = {
    ...baseAdapter,
    ...(options.lazySessionRef ? { sessionRefTiming: "lazy" as const } : {}),
    ...options.adapterOverrides,
  };
  const binding = options.binding ?? bindingOf(agent, adapter);
  const paseo = options.paseo ?? createFakePaseo();
  const events: ProviderEvent[] = [];
  let currentAgent: AgentInfo | null = agent;

  const session = new MuxHarnessSession("local-session", binding, {
    adapter,
    listAgents: options.listAgents ?? (async () => (currentAgent ? [currentAgent] : [])),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    request: mockBackendRequest(async (method, params) => {
      if (method === "pane.process_info") {
        const paneId = (params as { pane_id?: string } | undefined)?.pane_id ?? currentAgent?.pane_id ?? agent.pane_id;
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: 100,
            tty: "/dev/pts/fake",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      if (method === "pane.process_identity" && options.processIdentity) {
        return options.processIdentity;
      }
      return { type: "agent_prompted", agent: currentAgent ?? agent };
    }),
    subscribe: async () => ({
      [Symbol.asyncIterator]: async function* () {},
      close() {},
    }),
    emit: (event) => {
      events.push(ProviderEventSchema.parse(event));
    },
    getPaseo: paseo.getPaseo,
    ...(options.metadataRetryBaseMs !== undefined ? { metadataRetryBaseMs: options.metadataRetryBaseMs } : {}),
  });
  sessions.push(session);

  if (options.open !== false) {
    await session.open(options.config ?? BASE_CONFIG, "skip");
  }

  return {
    session,
    paseo,
    events,
    get agent() {
      return currentAgent;
    },
    setAgent(next: AgentInfo | null) {
      currentAgent = next;
    },
  };
}

describe("buildMuxAgentMetadata", () => {
  it("maps terminalId prefixes to backend kind and populates schema-valid fields without live state", () => {
    const cases = [
      { terminalId: "hc:t1", paneId: "hc:t1", workspaceId: "hc:ws:main", expectedBackend: "herdr-core" },
      { terminalId: "rex:block:b1", paneId: "rex:block:b1", workspaceId: "rex:ws:s1", expectedBackend: "rex" },
      { terminalId: "tmux:%4", paneId: "tmux:%4", workspaceId: "tmux:ws:$1", expectedBackend: "tmux" },
    ] as const;

    for (const c of cases) {
      const agent = makeAgent({
        terminal_id: c.terminalId,
        pane_id: c.paneId,
        workspace_id: c.workspaceId,
        agent_status: "working",
        interactive_ready: true,
      });
      const built = buildMuxAgentMetadata(
        { harness: "claude", terminalId: c.terminalId, sessionRef: { kind: "id", value: "sess-42" } },
        agent,
        "active",
      );
      expect(built).toEqual({
        version: MUX_METADATA_VERSION,
        backend: c.expectedBackend,
        terminalId: c.terminalId,
        paneId: c.paneId,
        workspaceId: c.workspaceId,
        harness: "claude",
        outcome: "active",
        sessionRef: { kind: "id", value: "sess-42" },
      });
      expect(muxAgentMetadataSchema.parse(built)).toEqual(built);
      expect(built).not.toHaveProperty("inputReady");
      expect(built).not.toHaveProperty("status");
      expect(built).not.toHaveProperty("agent_status");
      expect(built).not.toHaveProperty("canSteer");
      expect(built).not.toHaveProperty("canRestart");
    }
  });

  it("sets paneId and workspaceId to null when pane is absent and returns null for unknown backend prefixes", () => {
    expect(
      buildMuxAgentMetadata({ harness: "codex", terminalId: "tmux:%9", sessionRef: null }, null, "readonly"),
    ).toEqual({
      version: 1,
      backend: "tmux",
      terminalId: "tmux:%9",
      paneId: null,
      workspaceId: null,
      harness: "codex",
      outcome: "readonly",
      sessionRef: null,
    });

    expect(
      buildMuxAgentMetadata({ harness: "codex", terminalId: "unprefixed", sessionRef: null }, makeAgent(), "active"),
    ).toBeNull();
    expect(
      buildMuxAgentMetadata({ harness: "codex", terminalId: "", sessionRef: null }, makeAgent(), "active"),
    ).toBeNull();
  });

  it("includes optional canConfigureModel when supplied and omits it when absent", () => {
    const withTrue = buildMuxAgentMetadata(
      { harness: "pi", terminalId: "tmux:%4", sessionRef: { kind: "path", value: "/tmp/pi.jsonl" } },
      makeAgent({ terminal_id: "tmux:%4", pane_id: "tmux:%4", workspace_id: "tmux:ws:$1" }),
      "active",
      { canConfigureModel: true },
    );
    expect(withTrue).toMatchObject({ harness: "pi", outcome: "active", canConfigureModel: true });
    expect(muxAgentMetadataSchema.parse(withTrue)).toEqual(withTrue);

    const withFalse = buildMuxAgentMetadata(
      { harness: "pi", terminalId: "tmux:%4", sessionRef: null },
      null,
      "readonly",
      { canConfigureModel: false },
    );
    expect(withFalse).toMatchObject({ harness: "pi", outcome: "readonly", canConfigureModel: false });
    expect(muxAgentMetadataSchema.parse(withFalse)).toEqual(withFalse);
  });
});

describe("MuxHarnessSession metadata mirroring", () => {
  it("writes metadata.mux with outcome active on activation", async () => {
    const rig = await setupSession({
      agent: makeAgent({
        terminal_id: "hc:t1",
        pane_id: "hc:t1",
        workspace_id: "hc:ws:space-a",
        agent_session: { source: "herdr-core:fake", agent: "fake", kind: "id", value: "fake-session-1" },
      }),
    });

    await vi.waitFor(() => expect(rig.paseo.calls).toHaveLength(1));
    expect(rig.paseo.calls[0]).toEqual({
      agentId: "paseo-agent-1",
      patch: {
        [MUX_METADATA_KEY]: {
          version: 1,
          backend: "herdr-core",
          terminalId: "hc:t1",
          paneId: "hc:t1",
          workspaceId: "hc:ws:space-a",
          harness: "fake",
          outcome: "active",
          sessionRef: { kind: "id", value: "fake-session-1" },
          canConfigureModel: false,
          canConfigureThinking: false,
          terminalOverlay: "closed",
        },
      },
    });
  });

  it("writes outcome readonly after freeze (both post-activation and pre-validation freeze)", async () => {
    // 1. Freeze after active validation keeps last validated paneId and workspaceId.
    const activeRig = await setupSession({
      agent: makeAgent({
        terminal_id: "tmux:%7",
        pane_id: "tmux:%7",
        workspace_id: "tmux:ws:$2",
      }),
    });
    await vi.waitFor(() => expect(activeRig.paseo.calls).toHaveLength(1));
    expect(activeRig.paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({ outcome: "active" });

    activeRig.session.freeze("Pane disappeared", "The agent is gone.");
    await vi.waitFor(() => expect(activeRig.paseo.calls).toHaveLength(2));
    expect(activeRig.paseo.calls[1]).toEqual({
      agentId: "paseo-agent-1",
      patch: {
        [MUX_METADATA_KEY]: {
          version: 1,
          backend: "tmux",
          terminalId: "tmux:%7",
          paneId: "tmux:%7",
          workspaceId: "tmux:ws:$2",
          harness: "fake",
          outcome: "readonly",
          sessionRef: { kind: "id", value: "fake-session-1" },
          canConfigureModel: false,
          canConfigureThinking: false,
          terminalOverlay: "closed",
        },
      },
    });

    // 2. Freeze before any pane validation succeeds writes readonly with null paneId/workspaceId.
    const missingRig = await setupSession({
      agent: makeAgent({ terminal_id: "rex:block:b9", pane_id: "rex:block:b9", workspace_id: "rex:ws:s9" }),
      listAgents: async () => [],
    });
    await vi.waitFor(() => expect(missingRig.paseo.calls).toHaveLength(1));
    expect(missingRig.session.state.outcome).toBe("readonly");
    expect(missingRig.paseo.calls[0]).toEqual({
      agentId: "paseo-agent-1",
      patch: {
        [MUX_METADATA_KEY]: {
          version: 1,
          backend: "rex",
          terminalId: "rex:block:b9",
          paneId: null,
          workspaceId: null,
          harness: "fake",
          outcome: "readonly",
          sessionRef: { kind: "id", value: "fake-session-1" },
          canConfigureModel: false,
          canConfigureThinking: false,
          terminalOverlay: "closed",
        },
      },
    });
  });

  it("skips duplicate writes when content is unchanged and writes again when sessionRef or terminal changes", async () => {
    const initialAgent = makeAgent({
      terminal_id: "tmux:%2",
      pane_id: "tmux:%2",
      workspace_id: "tmux:ws:$0",
      agent_session: null,
    });
    const rig = await setupSession({ agent: initialAgent, lazySessionRef: true });
    await vi.waitFor(() => expect(rig.paseo.calls).toHaveLength(1));
    expect(rig.paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({
      terminalId: "tmux:%2",
      paneId: "tmux:%2",
      workspaceId: "tmux:ws:$0",
      outcome: "active",
      sessionRef: null,
    });

    // Live polled status/readiness changes must NOT trigger duplicate metadata writes.
    rig.setAgent({ ...initialAgent, agent_status: "working", interactive_ready: false, revision: 1 });
    await rig.session.live.reconcile();
    rig.setAgent({ ...initialAgent, agent_status: "idle", interactive_ready: true, revision: 2 });
    await rig.session.live.reconcile();
    expect(rig.paseo.calls).toHaveLength(1);

    // Lazy sessionRef adoption triggers an updated write.
    const withRef: AgentInfo = {
      ...initialAgent,
      agent_session: { source: "tmux:fake", agent: "fake", kind: "id", value: "fake-session-1" },
      revision: 3,
    };
    rig.setAgent(withRef);
    await rig.session.live.reconcile();
    await vi.waitFor(() => expect(rig.paseo.calls).toHaveLength(2));
    expect(rig.paseo.calls[1]?.patch[MUX_METADATA_KEY]).toMatchObject({
      terminalId: "tmux:%2",
      sessionRef: { kind: "id", value: "fake-session-1" },
      outcome: "active",
    });

    // Another reconcile with the same ref is deduplicated.
    await rig.session.live.reconcile();
    expect(rig.paseo.calls).toHaveLength(2);

    // Terminal / pane / workspace move (recovered by native sessionRef) triggers a new write.
    rig.setAgent({
      ...withRef,
      terminal_id: "tmux:%11",
      pane_id: "tmux:%11",
      workspace_id: "tmux:ws:$5",
      revision: 4,
    });
    await rig.session.live.reconcile();
    await vi.waitFor(() => expect(rig.paseo.calls).toHaveLength(3));
    expect(rig.paseo.calls[2]?.patch[MUX_METADATA_KEY]).toMatchObject({
      backend: "tmux",
      terminalId: "tmux:%11",
      paneId: "tmux:%11",
      workspaceId: "tmux:ws:$5",
      sessionRef: { kind: "id", value: "fake-session-1" },
      outcome: "active",
    });
  });

  it("serializes writes so an in-flight active write cannot overwrite a subsequent readonly freeze", async () => {
    const paseo = createFakePaseo();
    let releaseFirst!: () => void;
    paseo.gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const rig = await setupSession({ paseo });
    // First write (active) is in flight and paused on the gate.
    expect(paseo.calls).toHaveLength(1);
    expect(paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({ outcome: "active" });

    // Freeze while the active write is still pending: readonly must wait its turn, not race ahead.
    paseo.gate = null;
    rig.session.freeze("Replaced", "Agent exited.");
    expect(paseo.calls).toHaveLength(1);

    releaseFirst();
    await vi.waitFor(() => expect(paseo.calls).toHaveLength(2));
    expect(paseo.calls.map((c) => (c.patch[MUX_METADATA_KEY] as { outcome: string }).outcome)).toEqual([
      "active",
      "readonly",
    ]);
  });

  it("retries after a failed write and never lets setMetadata errors or missing paseo affect session behavior", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1. Async rejection (e.g. host lacking entityMetadata) does not disrupt the session. It is retried on a backoff
    // timer, never once per reconcile, and stops being re-sent once a write succeeds.
    const failingPaseo = createFakePaseo();
    failingPaseo.error = new Error("Update the host to use metadata.");
    const rig1 = await setupSession({ paseo: failingPaseo, metadataRetryBaseMs: 20 });
    expect(rig1.session.state.outcome).toBe("active");
    expect(rig1.events.some((e) => e.type === "session.ready")).toBe(true);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    const afterFirstFailure = failingPaseo.calls.length;
    await rig1.session.live.reconcile();
    await rig1.session.live.reconcile();
    expect(failingPaseo.calls.length).toBe(afterFirstFailure);

    await vi.waitFor(() => expect(failingPaseo.calls.length).toBeGreaterThan(afterFirstFailure));
    expect(warn).toHaveBeenCalledTimes(1);

    failingPaseo.error = null;
    await vi.waitFor(() => expect(failingPaseo.succeeded).toBe(1));
    const afterRecovery = failingPaseo.calls.length;
    await rig1.session.live.reconcile();
    expect(failingPaseo.calls.length).toBe(afterRecovery);

    // 2. Synchronous throw from setMetadata never disrupts session activation or freeze.
    const syncThrowPaseo = createFakePaseo();
    syncThrowPaseo.throwSync = new Error("boom sync");
    const rig2 = await setupSession({ paseo: syncThrowPaseo });
    expect(rig2.session.state.outcome).toBe("active");
    expect(rig2.events.some((e) => e.type === "session.ready")).toBe(true);
    rig2.session.freeze("Done", "Stopped");
    expect(rig2.session.state.outcome).toBe("readonly");

    // 3. Null getPaseo() leaves session completely unaffected, and the pending write lands once paseo is available.
    const latePaseo = createFakePaseo();
    latePaseo.present = false;
    const rig3 = await setupSession({ paseo: latePaseo, metadataRetryBaseMs: 10 });
    expect(rig3.session.state.outcome).toBe("active");
    expect(rig3.events.some((e) => e.type === "session.ready")).toBe(true);
    expect(latePaseo.calls).toHaveLength(0);
    latePaseo.present = true;
    await vi.waitFor(() => expect(latePaseo.calls).toHaveLength(1));

    // 4. Paseo ref without setMetadata (older host/fake) leaves session completely unaffected.
    const noCapPaseo = createFakePaseo();
    noCapPaseo.includeSetMetadata = false;
    const rig4 = await setupSession({ paseo: noCapPaseo });
    expect(rig4.session.state.outcome).toBe("active");
    expect(rig4.events.some((e) => e.type === "session.ready")).toBe(true);
    rig4.session.freeze("Frozen", "Done");
    expect(rig4.session.state.outcome).toBe("readonly");
    expect(noCapPaseo.calls).toHaveLength(0);
  });

  it("writes the readonly freeze later when it happens while no paseo handle is available", async () => {
    const paseo = createFakePaseo();
    paseo.present = false;
    const rig = await setupSession({ paseo, metadataRetryBaseMs: 10 });
    rig.session.freeze("Replaced", "Agent exited.");
    // Frozen sessions never reconcile again; the pending payload must still land.
    paseo.present = true;
    await vi.waitFor(() => expect(paseo.calls).toHaveLength(1));
    expect(paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({ outcome: "readonly" });
  });

  it("still writes a readonly freeze queued behind an in-flight write when the chat closes", async () => {
    const paseo = createFakePaseo();
    let releaseFirst!: () => void;
    paseo.gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const rig = await setupSession({ paseo });
    expect(paseo.calls).toHaveLength(1);
    paseo.gate = null;
    rig.session.freeze("Replaced", "Agent exited.");
    rig.session.close();
    releaseFirst();
    await vi.waitFor(() => expect(paseo.calls).toHaveLength(2));
    expect(paseo.calls[1]?.patch[MUX_METADATA_KEY]).toMatchObject({ outcome: "readonly" });
  });

  it("does not write before session.opened on a pane-bound open", async () => {
    const paseo = createFakePaseo();
    let openedAtFirstCall: boolean | null = null;
    const rig = await setupSession({ paseo, open: false, paneBound: true });
    paseo.onCall = () => {
      openedAtFirstCall ??= rig.events.some((e) => e.type === "session.opened");
    };
    await rig.session.open(BASE_CONFIG, "skip");
    await vi.waitFor(() => expect(paseo.calls).toHaveLength(1));
    expect(openedAtFirstCall).toBe(true);
  });

  it("mirrors metadata through createMuxProvider when binding via muxBind and on persistence resume", async () => {
    const agent = makeAgent({
      terminal_id: "tmux:%21",
      pane_id: "tmux:%21",
      workspace_id: "tmux:ws:$3",
    });
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }]);
    const adapter = makeFakeAdapter(store);
    const paseo = createFakePaseo();

    const provider = createMuxProvider(adapter, async () => "test-scope", {
      createClient: async () => ({
        request: mockBackendRequest(async (method) => {
          if (method === "agent.list") return { type: "agent_list", agents: [agent] };
          if (method === "pane.list") return { type: "pane_list", panes: [] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: agent.pane_id,
                foreground_process_group_id: 200,
                tty: "/dev/pts/21",
                foreground_processes: [{ pid: 200, name: "fake" }],
              },
            };
          }
          return { type: "ok" };
        }),
        ping: async () => ({ type: "pong", version: "1.0.0", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        subscribe: () => ({
          [Symbol.asyncIterator]: async function* () {},
          close() {},
        }),
      }),
      getPaseo: paseo.getPaseo,
    });

    const conn = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
    try {
      await conn.send({
        type: "session.open",
        requestId: "req-bind",
        sessionId: "sess-bind",
        config: {
          ...BASE_CONFIG,
          providerOptions: { [MUX_BIND_OPTION]: { terminalId: agent.terminal_id } },
        },
        history: "skip",
      });
      await vi.waitFor(() => expect(paseo.calls).toHaveLength(1));
      expect(paseo.calls[0]).toEqual({
        agentId: "paseo-agent-1",
        patch: {
          [MUX_METADATA_KEY]: {
            version: 1,
            backend: "tmux",
            terminalId: "tmux:%21",
            paneId: "tmux:%21",
            workspaceId: "tmux:ws:$3",
            harness: "fake",
            outcome: "active",
            sessionRef: { kind: "id", value: "fake-session-1" },
            canConfigureModel: false,
            canConfigureThinking: false,
            terminalOverlay: "closed",
          },
        },
      });
      // Close first session and wait for session.closed before opening resumed session for same pane.
      await conn.send({ type: "session.close", requestId: "req-close", sessionId: "sess-bind" });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.closed" && e.sessionId === "sess-bind")).toBe(true));
      await conn.send({
        type: "session.open",
        requestId: "req-resume",
        sessionId: "sess-resume",
        config: { ...BASE_CONFIG, env: { PASEO_AGENT_ID: "paseo-agent-2" } },
        persistence: persistenceOf(bindingOf(agent, adapter)),
        history: "skip",
      });
      await vi.waitFor(() => expect(paseo.calls).toHaveLength(2));
      expect(paseo.calls[1]?.agentId).toBe("paseo-agent-2");
    } finally {
      await conn.close();
    }
  });

  it("mirrors canConfigureModel=true only for active non-degraded local configuring sessions, and false for degraded, remote, frozen, and non-configuring adapters", async () => {
    // Sibling adapter capability audit: Pi supports live model + thinking (companion); Codex supports model-only (tui-slash).
    expect(supportsConfigure(piAdapter)).toBe(true);
    expect(supportsConfigureModel(piAdapter)).toBe(true);
    expect(supportsConfigureThinking(piAdapter)).toBe(true);
    expect(supportsLiveReadConfig(piAdapter)).toBe(true);
    expect(supportsConfigure(codexAdapter)).toBe(true);
    expect(supportsConfigureModel(codexAdapter)).toBe(true);
    expect(supportsConfigureThinking(codexAdapter)).toBe(false);
    expect(supportsLiveReadConfig(codexAdapter)).toBe(false);
    expect(supportsConfigure(claudeAdapter)).toBe(false);
    expect(supportsConfigure(agyAdapter)).toBe(false);
    expect(supportsConfigure(genericAdapter)).toBe(false);

    const configureHooks: Partial<HarnessAdapter> = {
      readConfig: async () => ({ model: "anthropic/claude-sonnet-4-6", thinkingLevel: null, models: [] }),
      configure: async () => ({
        type: "configured",
        config: { model: "anthropic/claude-sonnet-4-6", thinkingLevel: null, models: [] },
      }),
    };

    // 1. Live local configuring session (e.g. Pi with active companion) -> true, then flips to false on freeze.
    const liveRig = await setupSession({
      agent: makeAgent({ terminal_id: "tmux:%10", pane_id: "tmux:%10", workspace_id: "tmux:ws:$0" }),
      adapterOverrides: {
        ...configureHooks,
        inspectInput: async ({ pid }) => ({ pid, instanceId: "companion-token-1" }),
      },
    });
    await vi.waitFor(() => expect(liveRig.paseo.calls).toHaveLength(1));
    expect(liveRig.paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({
      outcome: "active",
      canConfigureModel: true,
    });

    liveRig.session.freeze("Reloaded", "Companion changed.");
    await vi.waitFor(() => expect(liveRig.paseo.calls).toHaveLength(2));
    expect(liveRig.paseo.calls[1]?.patch[MUX_METADATA_KEY]).toMatchObject({
      outcome: "readonly",
      canConfigureModel: false,
    });

    // 2. Degraded local configuring session (backend fallback without companion) -> false.
    const degradedRig = await setupSession({
      agent: makeAgent({ terminal_id: "hc:t10", pane_id: "hc:t10", workspace_id: "hc:ws:main" }),
      adapterOverrides: {
        ...configureHooks,
        inspectInput: async ({ pid }) => ({
          pid,
          instanceId: `backend:local:${pid}`,
          degraded: { title: "Degraded", description: "No companion" },
        }),
      },
    });
    await vi.waitFor(() => expect(degradedRig.paseo.calls).toHaveLength(1));
    expect(degradedRig.paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({
      outcome: "active",
      canConfigureModel: false,
    });

    // 3. Backend-prefixed instanceId without degraded notice still reports false.
    const backendPrefixRig = await setupSession({
      agent: makeAgent({ terminal_id: "rex:block:b10", pane_id: "rex:block:b10", workspace_id: "rex:ws:s1" }),
      adapterOverrides: {
        ...configureHooks,
        inspectInput: async ({ pid }) => ({ pid, instanceId: `backend:fallback:${pid}` }),
      },
    });
    await vi.waitFor(() => expect(backendPrefixRig.paseo.calls).toHaveLength(1));
    expect(backendPrefixRig.paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({
      outcome: "active",
      canConfigureModel: false,
    });

    // 4. Remote configuring session (herdr-core remote pane) -> false even when active.
    const remoteRig = await setupSession({
      agent: makeAgent({
        terminal_id: "hc:remote-box/t10",
        pane_id: "hc:remote-box/t10",
        workspace_id: "hc:remote-box/ws:main",
      }),
      capabilities: () => ({
        closePane: true,
        processIdentity: { local: true, remote: true },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
      }),
      processIdentity: {
        type: "pane_process_identity",
        supported: true,
        remote: true,
        host: "remote-box",
        pid: 100,
        instanceId: "remote:remote-box:100@tok",
        tty: null,
      },
      adapterOverrides: {
        ...configureHooks,
        inputCompanionStatus: async () => ({ ok: true }),
        inspectInput: async ({ pid }) => ({
          pid,
          instanceId: `backend:remote:remote-box:${pid}@tok`,
          degraded: { title: "Remote", description: "Remote backend input" },
        }),
      },
    });
    await vi.waitFor(() => expect(remoteRig.paseo.calls).toHaveLength(1));
    expect(remoteRig.paseo.calls[0]?.patch[MUX_METADATA_KEY]).toMatchObject({
      backend: "herdr-core",
      terminalId: "hc:remote-box/t10",
      outcome: "active",
      canConfigureModel: false,
    });
  });
});
