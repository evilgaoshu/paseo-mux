import { expect, it, vi } from "vitest";
import { paneClaims } from "../server/pane-claims.js";
import { RestartError, restartAgent } from "../server/restart.js";
import type { MuxHarnessSession } from "../server/session.js";
import { BackendError } from "../server/backend/types.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import { mockBackendRequest } from "./fake-backend.js";
const piAdapter = { ...realPiAdapter, inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: "restarted" }) };

const SESSION = { source: "herdr:pi", agent: "pi", kind: "path", value: "/s/a.jsonl" };
const agentInfo = (over: object = {}) => ({ terminal_id: "t1", name: null, agent: "pi", agent_status: "idle", agent_session: SESSION,
  workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", focused: false, interactive_ready: true, revision: 1, ...over });
const proc = (pid: number, name: string, argv0?: string) => ({ type: "pane_process_info", process_info: { pane_id: "w1:p1", foreground_process_group_id: pid, foreground_processes: [{ pid, name, argv0 }] } });

/** Scripted backend: Pi (pid 10) until SIGTERM, then the shell, then Pi again (pid 20) once started. */
function rig(options: { name?: string; status?: string; exits?: boolean; afterExitProc?: ReturnType<typeof proc>; startErrors?: Error[]; restartedRef?: typeof SESSION | null; ready?: boolean; kind?: string } = {}) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const signals: number[] = [];
  let phase: "old" | "shell" | "new" = "old";
  const startErrors = [...(options.startErrors ?? [])];
  let clock = 0;
  const deps = {
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    signal: (pid: number) => { signals.push(pid); if (options.exits !== false) phase = "shell"; },
    request: mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "agent.list") return { type: "agent_list", agents: phase === "shell" ? [] : [agentInfo({ agent: options.kind ?? "pi", name: options.name ?? null,
        ...(phase === "new" ? { agent_session: options.restartedRef === undefined ? SESSION : options.restartedRef, interactive_ready: options.ready ?? true } : {}),
        agent_status: phase === "old" ? options.status ?? "idle" : "idle" })] };
      if (method === "pane.process_info") return phase === "old" ? proc(10, "node", "pi") : phase === "shell" ? (options.afterExitProc ?? proc(5, "zsh")) : proc(20, "node", "pi");
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null,
          pid: phase === "old" ? 10 : phase === "shell" ? 5 : 20, instanceId: null, tty: null };
      }
      if (method === "pane.send_keys") {
        return { type: "ok" };
      }
      if (method === "agent.start") {
        if (typeof params?.name !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(params.name)) {
          throw new BackendError("invalid_params", "agent.start requires a valid name");
        }
        const error = startErrors.shift();
        if (error && !(error instanceof BackendError)) phase = "new";
        if (error) throw error;
        phase = "new";
        return { type: "agent_started", agent: agentInfo({ launch_pending: true }) };
      }
      throw new Error(`unexpected ${method}`);
    }),
  };
  return { deps, calls, signals };
}

it("stops the idle agent and resumes the same session in the same pane", async () => {
  const { deps, calls, signals } = rig();
  await expect(restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  expect(signals).toEqual([10]);
  expect(calls.find((call) => call.method === "agent.start")?.params).toMatchObject({ kind: "pi", pane_id: "w1:p1", args: ["--session", "/s/a.jsonl"] });
  expect(calls.find((call) => call.method === "agent.start")?.params?.name).toMatch(/^paseo-[a-f0-9]+$/);
  // Every agent read is targeted so backends answer live rather than from their overview cache.
  const lists = calls.filter((call) => call.method === "agent.list");
  expect(lists.length).toBeGreaterThan(0);
  for (const call of lists) expect(call.params).toEqual({ terminal_id: "t1" });
});

it("preserves the existing agent name on restart", async () => {
  const { deps, calls } = rig({ name: "reviewer" });
  await restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" });
  expect(calls.find((call) => call.method === "agent.start")?.params?.name).toBe("reviewer");
});

it("reconciles an uncertain start with the companion even when the backend readiness lags, without starting twice", async () => {
  const { deps, calls } = rig({ startErrors: [new Error("socket timed out")], ready: false });
  await expect(restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  expect(calls.filter(c => c.method === "agent.start")).toHaveLength(1);
});

it("does not report success for a different native session or an unavailable input companion", async () => {
  const changed = rig({ restartedRef: { ...SESSION, value: "/s/replaced.jsonl" } });
  await expect(restartAgent(changed.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/input couldn't be verified/);
  const missing = rig();
  await expect(restartAgent(missing.deps, { ...piAdapter, inspectInput: async () => { throw new Error("missing"); } },
    { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/input couldn't be verified/);
});

it("refuses a working agent without touching it", async () => {
  const { deps, signals, calls } = rig({ status: "working" });
  await expect(restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/idle or finished.*working/);
  expect(signals).toEqual([]);
  expect(calls.some((call) => call.method === "agent.start")).toBe(false);
});

it("never starts a second process when the old one doesn't exit", async () => {
  const { deps, calls } = rig({ exits: false });
  await expect(restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/didn't exit.*nothing was started/);
  expect(calls.some((call) => call.method === "agent.start")).toBe(false);
});

it("retries only while the backend still reports the pane busy", async () => {
  const busy = rig({ startErrors: [new BackendError("agent_pane_busy", "busy"), new BackendError("agent_pane_busy", "busy")] });
  await expect(restartAgent(busy.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  expect(busy.calls.filter((call) => call.method === "agent.start")).toHaveLength(3);

  const failed = rig({ startErrors: [new BackendError("invalid_request", "bad args")] });
  const error = await restartAgent(failed.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(RestartError);
  expect(String(error)).toMatch(/starting it again failed.*pi --session \/s\/a.jsonl/);
  expect(failed.calls.filter((call) => call.method === "agent.start")).toHaveLength(1);
});

it("starts the agent with launch.kind when it differs from the adapter id", async () => {
  const { deps, calls, signals } = rig({ kind: "test-tui" });
  const kindAdapter = { ...piAdapter, launch: { kind: "test-tui", args: () => [] } };
  await expect(restartAgent(deps, kindAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  expect(calls.find((call) => call.method === "agent.start")?.params).toMatchObject({ kind: "test-tui" });
  expect(signals).toEqual([10]);
});

it("refuses an adapter without launch before any request or signal", async () => {
  const { deps, calls, signals } = rig();
  const bindOnly = { ...piAdapter, launch: undefined };
  await expect(restartAgent(deps, bindOnly, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/can't be restarted/);
  expect(calls).toEqual([]);
  expect(signals).toEqual([]);
});

it("refuses an agent that moved panes or has no saved session", async () => {
  const moved = rig();
  await expect(restartAgent(moved.deps, piAdapter, { terminalId: "t1", paneId: "w1:p9" })).rejects.toThrow(/moved to another pane/);
  const noSession = rig();
  const request = noSession.deps.request;
  noSession.deps.request = mockBackendRequest(async (method, params) => method === "agent.list"
    ? { type: "agent_list", agents: [agentInfo({ agent_session: null })] } : request(method, params as never));
  await expect(restartAgent(noSession.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/no saved session/);
  expect(noSession.signals).toEqual([]);
});

it("allows null restarted agent_session for sessionRefTiming='lazy' adapters while rejecting mismatched non-null refs, wrong companion sessions, and non-lazy null refs", async () => {
  expect(realPiAdapter.sessionRefTiming).toBe("lazy");
  const immediateAdapter = { ...piAdapter, sessionRefTiming: "immediate" as const };

  // Lazy adapter (Pi): restarted agent_session stays null -> succeeds only once process & inspectInput verify the exact ref.
  const lazyNull = rig({ restartedRef: null });
  const inspectedRefs: Array<{ kind: string; value: string } | null> = [];
  const verifyingPi = {
    ...piAdapter,
    inspectInput: async ({ pid, ref }: { pid: number; ref: { kind: string; value: string } | null }) => {
      inspectedRefs.push(ref);
      return { pid, instanceId: "restarted" };
    },
  };
  await expect(restartAgent(lazyNull.deps, verifyingPi, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  expect(inspectedRefs).toEqual([{ kind: SESSION.kind, value: SESSION.value }]);

  // Lazy adapter (Pi): if inspectInput rejects (e.g. companion ref_mismatch because Pi opened a wrong session), still rejected.
  const wrongCompanionSession = rig({ restartedRef: null });
  const rejectingPi = {
    ...piAdapter,
    inspectInput: async () => { throw new Error("The Pi session changed; reconnect before continuing."); },
  };
  await expect(restartAgent(wrongCompanionSession.deps, rejectingPi, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/input couldn't be verified/);

  // Lazy adapter: restarted agent_session is non-null but different -> still rejected.
  const lazyMismatch = rig({ restartedRef: { ...SESSION, value: "/s/other.jsonl" } });
  await expect(restartAgent(lazyMismatch.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/input couldn't be verified/);

  // Immediate (non-lazy) adapter: restarted agent_session null -> still rejected.
  const immediateNull = rig({ restartedRef: null });
  await expect(restartAgent(immediateNull.deps, immediateAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/input couldn't be verified/);
});

it("clears leftover shell line input with ctrl+e + ctrl+u (never ctrl+c) before agent.start, and skips clearing if a non-shell process is foreground (#154)", async () => {
  const shellRig = rig();
  await expect(restartAgent(shellRig.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  const clearIdx = shellRig.calls.findIndex((c) => c.method === "pane.send_keys");
  const startIdx = shellRig.calls.findIndex((c) => c.method === "agent.start");
  expect(clearIdx).toBeGreaterThan(-1);
  expect(startIdx).toBeGreaterThan(clearIdx);
  expect(shellRig.calls[clearIdx]?.params).toEqual({ pane_id: "w1:p1", keys: ["ctrl+e", "ctrl+u"] });
  expect(shellRig.calls.filter((c) => c.method === "pane.send_keys").flatMap((c) => (c.params?.keys as string[]) ?? [])).not.toContain("ctrl+c");

  // If another non-shell process (e.g. vim) took over instead of a shell, never send ctrl+e/ctrl+u into it.
  const busyRig = rig({
    afterExitProc: proc(77, "vim"),
    startErrors: Array.from({ length: 25 }, () => new BackendError("agent_pane_busy", "pane is busy")),
  });
  await expect(restartAgent(busyRig.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(RestartError);
  expect(busyRig.calls.some((c) => c.method === "pane.send_keys")).toBe(false);
});

it("freezes an active session claiming a restarted pane so an immediate rebind never races the 2s poll (#192)", () => {
  const freezeOld = vi.fn();
  const oldState = {
    outcome: "active" as "active" | "readonly",
    binding: { terminalId: "tmux:%99", occupant: { pid: 1001, tty: "/dev/ttys001" } },
  };
  const oldSession = {
    isAborted: false,
    state: oldState,
    freeze(title: string, description: string) {
      freezeOld(title, description);
      oldState.outcome = "readonly";
    },
  } as unknown as MuxHarnessSession;
  const freshSession = {
    isAborted: false,
    state: {
      outcome: "active" as const,
      binding: { terminalId: "tmux:%99", occupant: { pid: 2002, tty: "/dev/ttys001" } },
    },
    freeze: vi.fn(),
  } as unknown as MuxHarnessSession;

  const releaseOld = paneClaims.claim("multi-backend", "tmux:%99", oldSession);
  expect(releaseOld).not.toBeNull();
  try {
    // Before freezeRestarted, the fresh session cannot claim the pane.
    expect(paneClaims.claim("multi-backend", "tmux:%99", freshSession)).toBeNull();

    // Passing the same PID does not freeze the session.
    paneClaims.freezeRestarted("tmux:%99", 1001);
    expect(freezeOld).not.toHaveBeenCalled();

    // Confirmed replacement PID freezes the old session immediately and unblocks claim.
    paneClaims.freezeRestarted("tmux:%99", 2002);
    expect(freezeOld).toHaveBeenCalledOnce();
    const releaseFresh = paneClaims.claim("multi-backend", "tmux:%99", freshSession);
    expect(releaseFresh).not.toBeNull();
    releaseFresh?.();
  } finally {
    releaseOld?.();
  }
});
