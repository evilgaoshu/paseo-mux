import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import {
  BackendError,
  InputValidationFreezeError,
  type BackendSubscription,
  type SubscriptionEventEnvelope,
} from "../server/backend/types.js";
import { bindingOf, type Binding } from "../server/binding.js";
import { BoundSessions, OpenSessions } from "../server/bound-sessions.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import type { HarnessAdapter, TranscriptSnapshot } from "../server/harness/types.js";
import { DEFAULT_RATE_LIMIT_MAX_IN_WINDOW, resetLogRateLimitsForTests } from "../server/log.js";
import { observability } from "../server/observability.js";
import { paneClaims } from "../server/pane-claims.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { auditPluginLogs } from "./support/e2e-log-gate.js";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
  observability.reset();
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: FAKE_HARNESS_ID,
    name: "fake-demo",
    agent_status: "idle",
    agent_session: { source: "hc:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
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

function captureConsole() {
  const entries: Array<{ stream: "stdout" | "stderr"; message: string }> = [
    { stream: "stdout", message: "[paseo] Plugin ready" },
  ];
  const lines: string[] = [];
  const push = (stream: "stdout" | "stderr") => (...args: unknown[]) => {
    const message = args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ");
    entries.push({ stream, message });
    lines.push(message);
  };
  vi.spyOn(console, "log").mockImplementation(push("stdout"));
  vi.spyOn(console, "info").mockImplementation(push("stdout"));
  vi.spyOn(console, "warn").mockImplementation(push("stdout"));
  vi.spyOn(console, "debug").mockImplementation(push("stdout"));
  vi.spyOn(console, "error").mockImplementation(push("stderr"));
  return { entries, lines };
}

function emptySub(): BackendSubscription {
  return {
    [Symbol.asyncIterator]: async function* () {},
    close() {},
  };
}

function makeControlledSub() {
  const queue: SubscriptionEventEnvelope[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  const push = (event: SubscriptionEventEnvelope) => {
    queue.push(event);
    wake?.();
    wake = null;
  };
  const close = () => {
    closed = true;
    wake?.();
    wake = null;
  };
  const subscription: BackendSubscription = {
    [Symbol.asyncIterator]: async function* () {
      while (!closed) {
        while (queue.length > 0) {
          yield queue.shift()!;
        }
        if (closed) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    close,
  };
  return { subscription, push, close };
}

interface RigOptions {
  id?: string;
  agent?: AgentInfo;
  adapter?: HarnessAdapter;
  binding?: Binding;
  listAgents?: () => Promise<AgentInfo[]>;
  procInfo?: () => PaneProcessInfo;
  subscribe?: () => Promise<BackendSubscription>;
  claimPane?: (terminalId: string) => boolean;
  routesNewWork?: (kind: string | null | undefined) => boolean;
  capabilities?: () => BackendCapabilities;
}

function createRig(options: RigOptions = {}) {
  const agent = options.agent ?? makeAgent();
  const store = new FakeTranscript();
  store.set([
    { id: "u1", kind: "user", text: "hello" },
    { id: "a1", kind: "assistant", text: "world" },
  ]);
  const adapter = options.adapter ?? makeFakeAdapter(store);
  const binding = options.binding ?? bindingOf(agent, adapter);
  const events: ProviderEvent[] = [];
  let currentAgent = agent;
  let currentProc: PaneProcessInfo = options.procInfo
    ? options.procInfo()
    : {
        pane_id: agent.pane_id,
        foreground_process_group_id: 100,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: 100, name: "fake" }],
      };

  const session = new MuxHarnessSession(options.id ?? "obs-sess", binding, {
    adapter,
    listAgents: options.listAgents ?? (async () => [structuredClone(currentAgent)]),
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: options.procInfo ? options.procInfo() : structuredClone(currentProc),
        };
      }
      return { type: "ok" };
    }),
    subscribe: options.subscribe ?? (async () => emptySub()),
    emit: (event) => events.push(event),
    ...(options.claimPane ? { claimPane: options.claimPane } : {}),
    ...(options.routesNewWork ? { routesNewWork: options.routesNewWork } : {}),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
  });
  cleanups.push(() => session.close());

  return {
    session,
    store,
    events,
    setAgent(next: AgentInfo) {
      currentAgent = next;
    },
    setProc(next: PaneProcessInfo) {
      currentProc = next;
    },
  };
}

describe("Session validation, freeze, and disconnect observability (#304)", () => {
  it("logs session_frozen with structured fields and updates recentFreezes for occupant, PID/TTY, input identity, session ref, and unavailable freezes", async () => {
    const cap = captureConsole();

    // 1. occupant_replaced
    {
      let isOcc = true;
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hi" }]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(store),
        isOccupant: () => isOcc,
      };
      const rig = createRig({ id: "f-occ", adapter });
      await rig.session.open(BASE_CONFIG, "skip");
      isOcc = false;
      rig.setProc({
        pane_id: "hc:t1",
        foreground_process_group_id: 222,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: 222, name: "zsh" }],
      });
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (line) =>
            line.includes("[paseo-mux:session]") &&
            line.includes("level=warn") &&
            line.includes("event=session_frozen") &&
            line.includes("reason=occupant_replaced") &&
            line.includes("prevPid=100") &&
            line.includes("nextPid=222") &&
            line.includes("hasRef=true"),
        ),
      ).toBe(true);
    }

    // 2. pid_or_tty_changed (PID change + TTY change)
    {
      const rig = createRig({ id: "f-pid", agent: makeAgent({ terminal_id: "hc:t2", pane_id: "hc:t2" }) });
      await rig.session.open(BASE_CONFIG, "skip");
      rig.setProc({
        pane_id: "hc:t2",
        foreground_process_group_id: 100,
        tty: "/dev/pts/99",
        foreground_processes: [{ pid: 100, name: "fake" }],
      });
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (line) =>
            line.includes("event=session_frozen") &&
            line.includes("paneId=hc:t2") &&
            line.includes("reason=pid_or_tty_changed") &&
            line.includes("prevPid=100") &&
            line.includes("nextPid=100") &&
            line.includes("ttyChanged=true"),
        ),
      ).toBe(true);
    }

    // 3. input_identity_changed
    {
      let instance = "instance-initial-001";
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hi" }]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(store),
        inspectInput: async ({ pid }) => ({ pid, instanceId: instance }),
      };
      const rig = createRig({
        id: "f-id",
        agent: makeAgent({ terminal_id: "hc:t3", pane_id: "hc:t3" }),
        adapter,
      });
      await rig.session.open(BASE_CONFIG, "skip");
      instance = "instance-changed-002";
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (line) =>
            line.includes("event=session_frozen") &&
            line.includes("paneId=hc:t3") &&
            line.includes("reason=input_identity_changed") &&
            line.includes("prevPid=100") &&
            line.includes("nextPid=100") &&
            line.includes("instanceChanged=true"),
        ),
      ).toBe(true);
    }

    // 4. session_changed
    {
      const rig = createRig({ id: "f-ref", agent: makeAgent({ terminal_id: "hc:t4", pane_id: "hc:t4" }) });
      await rig.session.open(BASE_CONFIG, "skip");
      rig.setAgent(
        makeAgent({
          terminal_id: "hc:t4",
          pane_id: "hc:t4",
          agent_session: { source: "hc:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-2" },
        }),
      );
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (line) =>
            line.includes("event=session_frozen") &&
            line.includes("paneId=hc:t4") &&
            line.includes("reason=session_changed") &&
            line.includes("refChanged=true") &&
            line.includes("hasRef=true"),
        ),
      ).toBe(true);
    }

    // 5. agent_unavailable
    {
      let gone = false;
      const baseAgent = makeAgent({ terminal_id: "hc:t5", pane_id: "hc:t5" });
      const rig = createRig({
        id: "f-gone",
        agent: baseAgent,
        listAgents: async () => (gone ? [] : [structuredClone(baseAgent)]),
      });
      await rig.session.open(BASE_CONFIG, "skip");
      gone = true;
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (line) =>
            line.includes("event=session_frozen") &&
            line.includes("paneId=hc:t5") &&
            line.includes("reason=agent_unavailable"),
        ),
      ).toBe(true);
    }

    const snap = observability.snapshot();
    expect(snap?.sessions?.freezes).toBe(5);
    expect(snap?.sessions?.recentFreezes?.map((f) => [f.paneId, f.adapter, f.reason])).toEqual([
      ["hc:t1", "fake", "occupant_replaced"],
      ["hc:t2", "fake", "pid_or_tty_changed"],
      ["hc:t3", "fake", "input_identity_changed"],
      ["hc:t4", "fake", "session_changed"],
      ["hc:t5", "fake", "agent_unavailable"],
    ]);
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("records explicit freeze reasons for conversation_branched, transcript_oversized, transcript_unsafe, open History unavailable, validation errors, and InputValidationFreezeError", async () => {
    const cap = captureConsole();

    // 1. conversation_branched
    {
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "branch a" }]);
      const adapter = makeFakeAdapter(store);
      const rig = createRig({ id: "f-branch", agent: makeAgent({ terminal_id: "hc:b1", pane_id: "hc:b1" }), adapter });
      await rig.session.open(BASE_CONFIG, "skip");
      store.set([{ id: "u2", kind: "user", text: "branch b" }]);
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
    }

    // 2 & 3. transcript_oversized and transcript_unsafe
    for (const [idx, kind] of (["oversized", "unsafe"] as const).entries()) {
      let unreadable: "oversized" | "unsafe" | undefined;
      const base = makeFakeAdapter();
      const adapter: HarnessAdapter = {
        ...base,
        openTranscript: () => ({
          async snapshot(): Promise<TranscriptSnapshot> {
            if (unreadable) {
              return {
                items: [],
                timestamps: {},
                turnState: "unknown",
                chainHead: null,
                chainIds: [],
                unreadable,
                extendsPrevious: () => false,
              };
            }
            return {
              items: [{ id: "u1", type: "user_message", text: "hello" }],
              timestamps: { u1: "" },
              turnState: "idle",
              chainHead: "u1",
              chainIds: ["u1"],
              extendsPrevious: () => true,
            };
          },
          subscribe: () => () => {},
          close() {},
        }),
      };
      const id = `hc:u${idx + 1}`;
      const rig = createRig({ id: `f-${kind}`, agent: makeAgent({ terminal_id: id, pane_id: id }), adapter });
      await rig.session.open(BASE_CONFIG, "skip");
      unreadable = kind;
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
    }

    // 4. open() missing_session_ref vs transcript_unresolvable
    {
      const missingRefAgent = makeAgent({ terminal_id: "hc:m1", pane_id: "hc:m1", agent_session: null });
      const rig1 = createRig({ id: "f-missing-ref", agent: missingRefAgent });
      await rig1.session.open(BASE_CONFIG, "skip");
      expect(rig1.session.state.outcome).toBe("readonly");

      const unresolvableAgent = makeAgent({
        terminal_id: "hc:m2",
        pane_id: "hc:m2",
        agent_session: { source: "hc:fake", agent: FAKE_HARNESS_ID, kind: "path", value: "/unreadable/path.jsonl" },
      });
      const rig2 = createRig({ id: "f-unresolvable", agent: unresolvableAgent });
      await rig2.session.open(BASE_CONFIG, "skip");
      expect(rig2.session.state.outcome).toBe("readonly");
    }

    // 5. InputValidationFreezeError during open() uses its structured reason code
    {
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hi" }]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(store),
        inspectInput: async () => {
          throw new InputValidationFreezeError(
            "companion_incompatible",
            "Input companion outdated",
            "Update the companion extension.",
          );
        },
      };
      const rig = createRig({ id: "f-ivfe", agent: makeAgent({ terminal_id: "hc:iv1", pane_id: "hc:iv1" }), adapter });
      await rig.session.open(BASE_CONFIG, "skip");
      expect(rig.session.state.outcome).toBe("readonly");
    }

    // 6. already_claimed
    {
      const rig = createRig({
        id: "f-claimed",
        agent: makeAgent({ terminal_id: "hc:cl1", pane_id: "hc:cl1" }),
        claimPane: () => false,
      });
      await rig.session.open(BASE_CONFIG, "skip");
      expect(rig.session.state.outcome).toBe("readonly");
    }

    // 7. wrong_provider
    {
      const rig = createRig({
        id: "f-wrong-prov",
        agent: makeAgent({ terminal_id: "hc:wp1", pane_id: "hc:wp1" }),
        routesNewWork: () => false,
      });
      await rig.session.open(BASE_CONFIG, "skip");
      expect(rig.session.state.outcome).toBe("readonly");
    }

    // 8. remote_unsupported
    {
      const rig = createRig({
        id: "f-remote",
        agent: makeAgent({ terminal_id: "hc:remote-box/t1", pane_id: "hc:remote-box/t1" }),
        capabilities: () => ({
          closePane: false,
          processIdentity: { local: true, remote: false },
          guardedWrite: "best-effort",
          terminalAttach: false,
          ansiScreenRead: false,
        }),
      });
      await rig.session.open(BASE_CONFIG, "skip");
      expect(rig.session.state.outcome).toBe("readonly");
    }

    // 9. agent_kind_changed
    {
      const rig = createRig({ id: "f-kind", agent: makeAgent({ terminal_id: "hc:ak1", pane_id: "hc:ak1" }) });
      await rig.session.open(BASE_CONFIG, "skip");
      rig.setAgent(makeAgent({ terminal_id: "hc:ak1", pane_id: "hc:ak1", agent: "other-agent" }));
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome).toBe("readonly");
    }

    const snap = observability.snapshot();
    expect(snap?.sessions?.freezes).toBe(10);
    expect(snap?.sessions?.recentFreezes?.map((f) => f.reason)).toEqual([
      "conversation_branched",
      "transcript_oversized",
      "transcript_unsafe",
      "missing_session_ref",
      "transcript_unresolvable",
      "companion_incompatible",
      "already_claimed",
      "wrong_provider",
      "remote_unsupported",
      "agent_kind_changed",
    ]);
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("logs session_disconnected, foreground_unknown, and session_reconnected on transient disconnects without freezing, and increments transientDisconnects", async () => {
    const cap = captureConsole();
    const controlled = makeControlledSub();
    cleanups.push(() => controlled.close());

    let mode: "ok" | "fg_unknown" | "timeout" | "pane_moved" = "ok";
    const baseAgent = makeAgent({ terminal_id: "hc:tr1", pane_id: "hc:tr1" });
    const rig = createRig({
      id: "tr-sess",
      agent: baseAgent,
      listAgents: async () => {
        if (mode === "timeout") {
          throw new BackendError("hc_timeout", "backend timed out after 5000ms");
        }
        return [structuredClone(baseAgent)];
      },
      procInfo: () =>
        mode === "fg_unknown"
          ? {
              pane_id: "hc:tr1",
              foreground_process_group_id: null,
              foreground_unknown: true,
              tty: "/dev/pts/1",
              foreground_processes: [],
            }
          : mode === "pane_moved"
            ? {
                pane_id: "hc:tr1-moved",
                foreground_process_group_id: 100,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 100, name: "fake" }],
              }
            : {
                pane_id: "hc:tr1",
                foreground_process_group_id: 100,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 100, name: "fake" }],
              },
      subscribe: async () => controlled.subscription,
    });

    await rig.session.open(BASE_CONFIG, "skip");
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.connected).toBe(true);

    // 1. foreground_unknown -> transient disconnect #1 -> reconnect
    mode = "fg_unknown";
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.connected).toBe(false);
    expect(cap.lines.some((l) => l.includes("event=foreground_unknown") && l.includes("paneId=hc:tr1"))).toBe(true);
    expect(
      cap.lines.some(
        (l) => l.includes("event=session_disconnected") && l.includes("paneId=hc:tr1") && l.includes("reasonCode=unavailable"),
      ),
    ).toBe(true);

    // Repeated retry while already disconnected does NOT double-count transientDisconnects.
    await rig.session.live.reconcile();
    expect(observability.snapshot()?.sessions?.transientDisconnects).toBe(1);

    mode = "ok";
    await rig.session.live.reconcile();
    expect(rig.session.state.connected).toBe(true);
    expect(
      cap.lines.some((l) => l.includes("level=info") && l.includes("event=session_reconnected") && l.includes("paneId=hc:tr1")),
    ).toBe(true);

    // 2. Backend timeout -> transient disconnect #2 -> reconnect
    mode = "timeout";
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.connected).toBe(false);
    expect(
      cap.lines.some((l) => l.includes("event=session_disconnected") && l.includes("reasonCode=hc_timeout")),
    ).toBe(true);

    mode = "ok";
    await rig.session.live.reconcile();
    expect(rig.session.state.connected).toBe(true);

    // 3. observer.disconnected subscription event -> transient disconnect #3 -> reconnect
    controlled.push({ event: "observer.disconnected", data: { reason: "socket dropped" } });
    await vi.waitFor(() => expect(rig.session.state.connected).toBe(false));
    expect(rig.session.state.outcome).toBe("active");
    expect(
      cap.lines.some((l) => l.includes("event=session_disconnected") && l.includes("reasonCode=observer_disconnected")),
    ).toBe(true);

    await rig.session.live.reconcile();
    expect(rig.session.state.connected).toBe(true);

    // 4. events_lost subscription event -> transient disconnect #4 -> reconnect
    controlled.push({ event: "events_lost", data: {}, eventsLost: true });
    await vi.waitFor(() => expect(rig.session.state.connected).toBe(false));
    expect(rig.session.state.outcome).toBe("active");
    expect(
      cap.lines.some((l) => l.includes("event=session_disconnected") && l.includes("reasonCode=events_lost")),
    ).toBe(true);

    await rig.session.live.reconcile();
    expect(rig.session.state.connected).toBe(true);

    // 5. Repeated pane move during validation -> transient disconnect #5 -> reconnect
    mode = "pane_moved";
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.connected).toBe(false);
    expect(
      cap.lines.some((l) => l.includes("event=session_disconnected") && l.includes("reasonCode=pane_moved")),
    ).toBe(true);

    mode = "ok";
    await rig.session.live.reconcile();
    expect(rig.session.state.connected).toBe(true);

    const snap = observability.snapshot();
    expect(snap?.sessions?.freezes).toBe(0);
    expect(snap?.sessions?.transientDisconnects).toBe(5);
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("logs readPidSessionRef and predictUnresolvableSessionRef caught errors with extractErrorCode, plus degraded input activation", async () => {
    const cap = captureConsole();
    const store = new FakeTranscript();
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy",
      readPidSessionRef: async () => {
        throw Object.assign(new Error("CANARY_PID_REF_MSG_001"), { code: "EACCES" });
      },
      predictUnresolvableSessionRef: async () => {
        throw new TypeError("CANARY_PREDICT_MSG_002");
      },
      inspectInput: async ({ pid }) => ({
        pid,
        instanceId: "safe-instance",
        degraded: {
          title: "Fallback input active",
          description: "Companion absent.",
        },
      }),
    };

    const agent = makeAgent({ terminal_id: "hc:lazy1", pane_id: "hc:lazy1", agent_session: null });
    const rig = createRig({ id: "lazy-err", agent, adapter });
    await rig.session.open(BASE_CONFIG, "skip");

    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.connected).toBe(true);
    expect(
      cap.lines.some(
        (l) =>
          l.includes("level=warn") &&
          l.includes("event=pid_session_ref_error") &&
          l.includes("paneId=hc:lazy1") &&
          l.includes("backendErrorCode=EACCES"),
      ),
    ).toBe(true);
    expect(
      cap.lines.some(
        (l) =>
          l.includes("level=warn") &&
          l.includes("event=predict_unresolvable_error") &&
          l.includes("paneId=hc:lazy1") &&
          l.includes("backendErrorCode=unknown_error"),
      ),
    ).toBe(true);
    expect(
      cap.lines.some(
        (l) => l.includes("level=info") && l.includes("event=input_degraded") && l.includes("paneId=hc:lazy1"),
      ),
    ).toBe(true);

    const allLogs = cap.lines.join("\n");
    expect(allLogs).not.toContain("CANARY_PID_REF_MSG_001");
    expect(allLogs).not.toContain("CANARY_PREDICT_MSG_002");
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("tracks live active/readonly/connected/disconnected counts in BoundSessions and OpenSessions and omits empty sessions from observability.snapshot", async () => {
    captureConsole();
    const bound = new BoundSessions();
    const open = new OpenSessions();

    expect(bound.sessionCounts()).toEqual({ active: 0, readonly: 0, connected: 0, disconnected: 0 });
    expect(open.sessionCounts()).toEqual({ active: 0, readonly: 0, connected: 0, disconnected: 0 });
    // Minimal diagnostics stay clean when counts, freezes, and disconnects are all zero.
    expect(observability.snapshot({ sessions: bound.sessionCounts() })).toBeUndefined();

    // Session 1: active + connected
    const rig1 = createRig({ id: "c1", agent: makeAgent({ terminal_id: "hc:c1", pane_id: "hc:c1" }) });
    bound.add(rig1.session);
    open.add(rig1.session);
    await rig1.session.open(BASE_CONFIG, "skip");

    // Session 2: active + disconnected
    const rig2 = createRig({
      id: "c2",
      agent: makeAgent({ terminal_id: "hc:c2", pane_id: "hc:c2" }),
      listAgents: async () => {
        throw new BackendError("timeout", "down");
      },
    });
    bound.add(rig2.session);
    open.add(rig2.session);
    await rig2.session.open(BASE_CONFIG, "skip");

    // Session 3: readonly (frozen)
    const rig3 = createRig({
      id: "c3",
      agent: makeAgent({ terminal_id: "hc:c3", pane_id: "hc:c3" }),
      listAgents: async () => [],
    });
    bound.add(rig3.session);
    open.add(rig3.session);
    await rig3.session.open(BASE_CONFIG, "skip");

    // Session 4: closed/aborted (must be excluded from counts)
    const rig4 = createRig({ id: "c4", agent: makeAgent({ terminal_id: "hc:c4", pane_id: "hc:c4" }) });
    bound.add(rig4.session);
    open.add(rig4.session);
    await rig4.session.open(BASE_CONFIG, "skip");
    rig4.session.close();

    expect(bound.sessionCounts()).toEqual({ active: 2, readonly: 1, connected: 1, disconnected: 1 });
    expect(open.sessionCounts()).toEqual({ active: 2, readonly: 1, connected: 1, disconnected: 1 });

    const snap = observability.snapshot({ sessions: bound.sessionCounts() });
    expect(snap?.sessions).toMatchObject({
      active: 2,
      readonly: 1,
      connected: 1,
      disconnected: 1,
      freezes: 1,
      transientDisconnects: 1,
    });
    // Repeated reconcile while still disconnected from open does not double-count transientDisconnects.
    await rig2.session.live.reconcile();
    expect(observability.snapshot({ sessions: bound.sessionCounts() })?.sessions?.transientDisconnects).toBe(1);
  });

  it("logs explicit freeze reasons from prompt, configure, and paneClaims.freezeRestarted, and rate-limits disconnect bursts", async () => {
    const cap = captureConsole();

    // 1. InputValidationFreezeError during prompt() logs exact error.reason (not "unknown")
    {
      let throwInPrompt = false;
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hi" }]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(store),
        inspectInput: async ({ pid }) => {
          if (throwInPrompt) {
            throw new InputValidationFreezeError(
              "companion_unavailable",
              "Input companion unavailable",
              "Companion socket closed.",
            );
          }
          return { pid, instanceId: "inst-prompt-1" };
        },
      };
      const rig = createRig({
        id: "f-prompt-ivfe",
        agent: makeAgent({ terminal_id: "hc:pr1", pane_id: "hc:pr1" }),
        adapter,
      });
      await rig.session.open(BASE_CONFIG, "skip");
      throwInPrompt = true;
      await rig.session.prompt({
        clientMessageId: "cm-ivfe-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "secret CANARY_PROMPT_1" }] },
      });
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (l) =>
            l.includes("event=session_frozen") &&
            l.includes("paneId=hc:pr1") &&
            l.includes("reason=companion_unavailable"),
        ),
      ).toBe(true);
    }

    // 2. InputValidationFreezeError during configure() logs exact error.reason (not "unknown")
    {
      const store = new FakeTranscript();
      store.set([
        { id: "u1", kind: "user", text: "hi" },
        { id: "a1", kind: "assistant", text: "ok" },
      ]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(store),
        readConfig: async () => ({
          models: [
            { id: "m1", label: "Model 1", thinkingLevels: [] },
            { id: "m2", label: "Model 2", thinkingLevels: [] },
          ],
          model: "m1",
          thinkingLevel: null,
        }),
        configure: async () => {
          throw new InputValidationFreezeError(
            "non_interactive",
            "Input companion unavailable",
            "Agent is running non-interactively.",
          );
        },
      };
      const rig = createRig({
        id: "f-cfg-ivfe",
        agent: makeAgent({ terminal_id: "hc:cf1", pane_id: "hc:cf1" }),
        adapter,
      });
      await rig.session.open(BASE_CONFIG, "skip");
      await rig.session.configure("req-cfg-1", { model: "m2" });
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (l) =>
            l.includes("event=session_frozen") &&
            l.includes("paneId=hc:cf1") &&
            l.includes("reason=non_interactive"),
        ),
      ).toBe(true);
    }

    // 3. paneClaims.freezeRestarted logs explicit agent_restarted with prevPid and nextPid
    {
      const rig = createRig({
        id: "f-restarted",
        agent: makeAgent({ terminal_id: "hc:rs1", pane_id: "hc:rs1" }),
      });
      const release = paneClaims.claim("multi-backend", "hc:rs1", rig.session);
      if (release) cleanups.push(release);
      await rig.session.open(BASE_CONFIG, "skip");
      paneClaims.freezeRestarted("hc:rs1", 999);
      expect(rig.session.state.outcome).toBe("readonly");
      expect(
        cap.lines.some(
          (l) =>
            l.includes("event=session_frozen") &&
            l.includes("paneId=hc:rs1") &&
            l.includes("reason=agent_restarted") &&
            l.includes("prevPid=100") &&
            l.includes("nextPid=999"),
        ),
      ).toBe(true);
    }

    // 4. Rate-limiting suppresses repeated foreground_unknown and session_disconnected bursts
    {
      let fgUnknown = false;
      const baseAgent = makeAgent({ terminal_id: "hc:rl1", pane_id: "hc:rl1" });
      const rig = createRig({
        id: "rl-burst",
        agent: baseAgent,
        procInfo: () =>
          fgUnknown
            ? {
                pane_id: "hc:rl1",
                foreground_process_group_id: null,
                foreground_unknown: true,
                tty: "/dev/pts/1",
                foreground_processes: [],
              }
            : {
                pane_id: "hc:rl1",
                foreground_process_group_id: 100,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 100, name: "fake" }],
              },
      });
      await rig.session.open(BASE_CONFIG, "skip");
      fgUnknown = true;
      for (let i = 0; i < 10; i++) {
        await rig.session.live.reconcile();
      }
      const fgLines = cap.lines.filter(
        (l) => l.includes("event=foreground_unknown") && l.includes("paneId=hc:rl1"),
      );
      const discLines = cap.lines.filter(
        (l) => l.includes("event=session_disconnected") && l.includes("paneId=hc:rl1"),
      );
      expect(fgLines.length).toBe(DEFAULT_RATE_LIMIT_MAX_IN_WINDOW);
      expect(discLines.length).toBe(DEFAULT_RATE_LIMIT_MAX_IN_WINDOW);
      expect(observability.snapshot()?.sessions?.transientDisconnects).toBe(1);
    }

    expect(cap.lines.join("\n")).not.toContain("CANARY_PROMPT_1");
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });

  it("never leaks companion tokens, local sessionRef file paths, or raw error messages to console.* or buildDiagnostics", async () => {
    const cap = captureConsole();
    const CANARY_INSTANCE = "CANARY_COMPANION_FOXTROT_006";
    const CANARY_PATH = "/Users/alice/private-repo/CANARY_SESSION_PATH_007.jsonl";
    const CANARY_ERR = "CANARY_ERR_DETAIL_008";

    const controlled = makeControlledSub();
    cleanups.push(() => controlled.close());

    let instanceVal = `inst:${CANARY_INSTANCE}:v1`;
    let failList = false;
    const store = new FakeTranscript();
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(store),
      sessionRefTiming: "lazy",
      resolveTranscript: async (ref) =>
        ref ? { path: ref.value, nativeSessionKey: "k1" } : null,
      readPidSessionRef: async () => {
        throw Object.assign(new Error(CANARY_ERR), { code: "EIO" });
      },
      predictUnresolvableSessionRef: async () => {
        throw new Error(CANARY_ERR);
      },
      inspectInput: async ({ pid }) => ({ pid, instanceId: instanceVal }),
    };

    const baseAgent = makeAgent({
      terminal_id: "hc:priv1",
      pane_id: "hc:priv1",
      agent_session: null,
    });
    const rig = createRig({
      id: "priv-sess",
      agent: baseAgent,
      adapter,
      listAgents: async () => {
        if (failList) throw new BackendError("hc_timeout", CANARY_ERR);
        return [structuredClone(baseAgent)];
      },
      subscribe: async () => controlled.subscription,
    });

    await rig.session.open(BASE_CONFIG, "skip");

    // Trigger transient backend error + observer disconnect carrying canary message.
    failList = true;
    await rig.session.live.reconcile();
    failList = false;
    await rig.session.live.reconcile();
    controlled.push({ event: "observer.disconnected", data: { reason: CANARY_ERR } });
    await vi.waitFor(() => expect(rig.session.state.connected).toBe(false));
    await rig.session.live.reconcile();

    // Adopt a local path ref, then trigger input_identity_changed with canary instance value.
    rig.session.state.binding.sessionRef = { kind: "path", value: CANARY_PATH };
    instanceVal = `inst:${CANARY_INSTANCE}:v2`;
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("readonly");

    const diag = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0.0", error: null },
      companion: { state: "current" },
      observability: observability.snapshot({
        sessions: { active: 0, readonly: 1, connected: 0, disconnected: 0 },
      }),
      agents: [],
    });

    const allLogs = cap.lines.join("\n");
    const serializedDiag = JSON.stringify(diag);
    for (const canary of [CANARY_INSTANCE, CANARY_PATH, CANARY_ERR]) {
      expect(allLogs).not.toContain(canary);
      expect(serializedDiag).not.toContain(canary);
    }
    expect(auditPluginLogs(cap.entries)).toEqual([]);
  });
});
