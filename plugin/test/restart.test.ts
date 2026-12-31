import { expect, it, vi } from "vitest";
import { paneClaims } from "../server/pane-claims.js";
import { RestartError, restartAgent, type RestartDeps } from "../server/restart.js";
import type { MuxHarnessSession } from "../server/session.js";
import type { LiveLocalProcess, ProcessIdentityReadOptions } from "../server/backend/process-instance.js";
import { BackendError } from "../server/backend/types.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import { mockBackendRequest } from "./fake-backend.js";
const piAdapter = { ...realPiAdapter, inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: "restarted" }) };

const SESSION = { source: "herdr:pi", agent: "pi", kind: "path", value: "/s/a.jsonl" };
const agentInfo = (over: object = {}) => ({ terminal_id: "t1", name: null, agent: "pi", agent_status: "idle", agent_session: SESSION,
  workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1", focused: false, interactive_ready: true, revision: 1, ...over });
const proc = (pid: number, name: string, argv0?: string, shellPid: number | null | "omit" = 5) => ({
  type: "pane_process_info",
  process_info: {
    pane_id: "w1:p1",
    ...(shellPid !== "omit" ? { shell_pid: shellPid } : {}),
    foreground_process_group_id: pid,
    foreground_processes: [{ pid, name, argv0 }],
  },
});

const interactiveShell = (pid = 5, name = "zsh", argv = ["-zsh"]): LiveLocalProcess => ({
  pid,
  name,
  argv,
  cmdline: argv.join(" "),
  instanceId: `${pid}@Thu Oct 30 22:13:44 2026`,
});

/** Scripted backend: Pi (pid 10) until SIGTERM, then the shell, then Pi again (pid 20) once started. */
function rig(options: {
  name?: string;
  status?: string;
  preKillStatus?: string;
  exits?: boolean;
  oldProc?: ReturnType<typeof proc>;
  preKillProc?: ReturnType<typeof proc>;
  afterExitProc?: ReturnType<typeof proc>;
  /** Foregrounds served first after the agent exits (a prompt hook running `git status`), then the shell. */
  afterExitSeq?: Array<ReturnType<typeof proc>>;
  startErrors?: Error[];
  restartedRef?: typeof SESSION | null;
  ready?: boolean;
  /** How many `agent.list` replies after the start still report `launch_pending`. */
  pendingLists?: number;
  kind?: string;
  identity?: Partial<{ remote: boolean; host: string | null; pid: number | null; instanceId: string | null }>;
  resetTerminal?: boolean;
  resetTerminalError?: Error;
  /** Pre-write rejections served first by `pane.reset_terminal`, then it succeeds. */
  resetPreErrors?: Error[];
  readProcessInstanceId?: RestartDeps["readProcessInstanceId"];
  inspectLocalProcess?: RestartDeps["inspectLocalProcess"];
} = {}) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const signals: number[] = [];
  const instanceIdCalls: Array<{ pid: number; options?: ProcessIdentityReadOptions }> = [];
  const inspectLocalCalls: number[] = [];
  let phase: "old" | "shell" | "new" = "old";
  let oldAgentListCount = 0;
  let newAgentListCount = 0;
  let oldProcInfoCount = 0;
  const startErrors = [...(options.startErrors ?? [])];
  let clock = 0;
  const readProcessInstanceId: NonNullable<RestartDeps["readProcessInstanceId"]> = async (pid, opts) => {
    instanceIdCalls.push({ pid, options: opts });
    if (options.readProcessInstanceId) return options.readProcessInstanceId(pid, opts);
    return `${pid}@Thu Oct 30 22:13:44 2026`;
  };
  const inspectLocalProcess: NonNullable<RestartDeps["inspectLocalProcess"]> = async (pid) => {
    inspectLocalCalls.push(pid);
    if (options.inspectLocalProcess) return options.inspectLocalProcess(pid);
    return interactiveShell(pid);
  };
  const deps: RestartDeps = {
    ...(options.resetTerminal !== undefined
      ? {
          capabilities: () => ({
            closePane: true,
            processIdentity: { local: true, remote: false },
            guardedWrite: "best-effort",
            terminalAttach: false,
            ansiScreenRead: true,
            resetTerminal: options.resetTerminal,
          }),
        }
      : {}),
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    signal: (pid: number) => { signals.push(pid); if (options.exits !== false) phase = "shell"; },
    readProcessInstanceId,
    inspectLocalProcess,
    request: mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "agent.list") {
        if (phase === "new") newAgentListCount += 1;
        let status = "idle";
        if (phase === "old") {
          oldAgentListCount += 1;
          status = oldAgentListCount > 1 && options.preKillStatus ? options.preKillStatus : (options.status ?? "idle");
        }
        return { type: "agent_list", agents: phase === "shell" ? [] : [agentInfo({ agent: options.kind ?? "pi", name: options.name ?? null,
          ...(phase === "new" ? { agent_session: options.restartedRef === undefined ? SESSION : options.restartedRef, interactive_ready: options.ready ?? true,
            launch_pending: newAgentListCount <= (options.pendingLists ?? 0) } : {}),
          agent_status: status })] };
      }
      if (method === "pane.process_info") {
        if (phase === "old") {
          oldProcInfoCount += 1;
          if (oldProcInfoCount > 1 && options.preKillProc) return options.preKillProc;
          return options.oldProc ?? proc(10, "node", "pi");
        }
        if (phase === "shell") return options.afterExitSeq?.shift() ?? options.afterExitProc ?? proc(5, "zsh");
        return proc(20, "node", "pi");
      }
      if (method === "pane.process_identity") {
        return {
          type: "pane_process_identity",
          supported: true,
          remote: options.identity?.remote ?? false,
          host: options.identity?.host ?? null,
          pid: options.identity?.pid !== undefined ? options.identity.pid : (phase === "old" ? 10 : phase === "shell" ? 5 : 20),
          instanceId: options.identity?.instanceId !== undefined ? options.identity.instanceId : null,
          tty: null,
        };
      }
      if (method === "pane.send_keys") {
        return { type: "ok" };
      }
      if (method === "pane.reset_terminal") {
        const pre = options.resetPreErrors?.shift();
        if (pre) throw pre;
        if (options.resetTerminalError) throw options.resetTerminalError;
        return { type: "ok" };
      }
      if (method === "agent.start") {
        if (typeof params?.name !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(params.name)) {
          throw new BackendError("invalid_params", "agent.start requires a valid name");
        }
        const error = startErrors.shift();
        if (
          error &&
          (!(error instanceof BackendError) ||
            ["timeout", "hc_timeout", "hc_closed", "hc_unavailable", "rex_timeout"].includes(error.code))
        ) {
          phase = "new";
        }
        if (error) throw error;
        phase = "new";
        return { type: "agent_started", agent: agentInfo({ launch_pending: true }) };
      }
      throw new Error(`unexpected ${method}`);
    }),
  };
  return { deps, calls, signals, instanceIdCalls, inspectLocalCalls };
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

it("waits until the backend stops reporting the restarted agent as launching", async () => {
  const { deps, calls } = rig({ pendingLists: 3 });
  await expect(restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  const started = calls.findIndex((call) => call.method === "agent.start");
  expect(calls.slice(started).filter((call) => call.method === "agent.list")).toHaveLength(4);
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

it("never sends key-encoded ctrl+e/ctrl+u/ctrl+c via pane.send_keys after SIGTERM, calls pane.reset_terminal only when capabilities.resetTerminal is true, passes shell expected_pid, and fails closed on reset_terminal rejection (#498, #501)", async () => {
  // 1. Backend without resetTerminal capability: keeps pre-kill writable probe, sends zero keys after SIGTERM, skips pane.reset_terminal, passes expected_pid to agent.start.
  const noResetRig = rig({ resetTerminal: false });
  await expect(restartAgent(noResetRig.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  const preKillProbeIdx = noResetRig.calls.findIndex(
    (c) => c.method === "pane.send_keys" && Array.isArray(c.params?.keys) && c.params.keys.length === 0,
  );
  const startIdx = noResetRig.calls.findIndex((c) => c.method === "agent.start");
  expect(preKillProbeIdx).toBeGreaterThan(-1);
  expect(noResetRig.calls[preKillProbeIdx]?.params).toEqual({
    pane_id: "w1:p1",
    keys: [],
    check_writable: true,
    expected_pid: 10,
  });
  expect(startIdx).toBeGreaterThan(preKillProbeIdx);
  expect(noResetRig.calls[startIdx]?.params).toMatchObject({ pane_id: "w1:p1", expected_pid: 5 });
  expect(noResetRig.calls.filter((c) => c.method === "pane.send_keys").flatMap((c) => (c.params?.keys as string[]) ?? [])).toEqual([]);
  expect(noResetRig.calls.some((c) => c.method === "pane.reset_terminal")).toBe(false);

  // 2. Backend with resetTerminal capability: calls pane.reset_terminal with verified shell expected_pid BEFORE agent.start.
  const resetRig = rig({ resetTerminal: true });
  await expect(restartAgent(resetRig.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  const resetIdx = resetRig.calls.findIndex((c) => c.method === "pane.reset_terminal");
  const resetStartIdx = resetRig.calls.findIndex((c) => c.method === "agent.start");
  expect(resetIdx).toBeGreaterThan(-1);
  expect(resetStartIdx).toBeGreaterThan(resetIdx);
  expect(resetRig.calls[resetIdx]?.params).toEqual({ pane_id: "w1:p1", expected_pid: 5 });
  expect(resetRig.calls.filter((c) => c.method === "pane.send_keys").flatMap((c) => (c.params?.keys as string[]) ?? [])).toEqual([]);

  // 3. If pane.reset_terminal fails (e.g. process_changed / pane busy), fail closed BEFORE calling agent.start and report manual command.
  const resetFailRig = rig({
    resetTerminal: true,
    resetTerminalError: new BackendError("process_changed", "The foreground process in the terminal changed"),
  });
  const resetErr = await restartAgent(resetFailRig.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(resetErr).toBeInstanceOf(RestartError);
  expect(String(resetErr)).toContain("Pi stopped, but resetting the terminal failed:");
  expect(String(resetErr)).toContain("Run `pi --session /s/a.jsonl` in the pane.");
  expect(resetFailRig.calls.some((c) => c.method === "agent.start")).toBe(false);

  // 4. If another non-shell process (e.g. vim) took over instead of a shell, skip pane.reset_terminal and send zero keys.
  const busyRig = rig({
    resetTerminal: true,
    afterExitProc: proc(77, "vim"),
    startErrors: Array.from({ length: 25 }, () => new BackendError("agent_pane_busy", "pane is busy")),
  });
  await expect(restartAgent(busyRig.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(RestartError);
  expect(busyRig.calls.some((c) => c.method === "pane.reset_terminal")).toBe(false);
  expect(
    busyRig.calls
      .filter((c) => c.method === "pane.send_keys")
      .flatMap((c) => (c.params?.keys as string[]) ?? []),
  ).toEqual([]);
});

it("treats non-definite post-write BackendErrors (hc_timeout, hc_closed, hc_unavailable, rex_timeout) as uncertain and observes without retrying agent.start (#498)", async () => {
  for (const code of ["hc_timeout", "hc_closed", "hc_unavailable", "rex_timeout"]) {
    const r = rig({ startErrors: [new BackendError(code, `simulated ${code}`)], ready: false });
    await expect(restartAgent(r.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }), code).resolves.toEqual({ pid: 20 });
    expect(r.calls.filter((c) => c.method === "agent.start"), code).toHaveLength(1);
  }
});

it("keeps polling after SIGTERM until the foreground is an idle shell, so the terminal reset and expected_pid always run (a prompt hook running git status), and fails closed if it never is (#513)", async () => {
  const hook = rig({ resetTerminal: true, afterExitSeq: [proc(88, "git"), proc(89, "git")] });
  await expect(restartAgent(hook.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  expect(hook.calls.find((c) => c.method === "pane.reset_terminal")?.params).toEqual({ pane_id: "w1:p1", expected_pid: 5 });
  expect(hook.calls.find((c) => c.method === "agent.start")?.params).toMatchObject({ expected_pid: 5 });

  const never = rig({ resetTerminal: true, afterExitProc: proc(88, "git") });
  const err = await restartAgent(never.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RestartError);
  expect(String(err)).toContain("did not return to an idle shell prompt");
  expect(String(err)).toContain("Run `pi --session /s/a.jsonl` in the pane.");
  expect(never.calls.some((c) => c.method === "agent.start" || c.method === "pane.reset_terminal")).toBe(false);
});

it("retries a pre-write process_changed / agent_pane_busy from pane.reset_terminal and agent.start for a bounded window (a prompt hook running an external command briefly owns the foreground), re-sending nothing once written (#513)", async () => {
  const changed = () => new BackendError("process_changed", "The foreground process in the terminal changed");
  const transient = rig({
    resetTerminal: true,
    resetPreErrors: [changed(), changed()],
    startErrors: [changed(), new BackendError("agent_pane_busy", "busy"), changed()],
  });
  await expect(restartAgent(transient.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  expect(transient.calls.filter((c) => c.method === "pane.reset_terminal")).toHaveLength(3);
  const starts = transient.calls.filter((c) => c.method === "agent.start");
  expect(starts).toHaveLength(4);
  for (const call of starts) expect(call.params).toMatchObject({ expected_pid: 5 });

  // A foreground that never returns to the shell still fails once the window ends, with the manual command.
  const stuck = rig({ startErrors: Array.from({ length: 200 }, changed) });
  const err = await restartAgent(stuck.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RestartError);
  expect(String(err)).toContain("starting it again failed");
  expect(String(err)).toContain("Run `pi --session /s/a.jsonl` in the pane.");
  const stuckStarts = stuck.calls.filter((c) => c.method === "agent.start").length;
  expect(stuckStarts).toBeGreaterThan(3);
  expect(stuckStarts).toBeLessThan(40);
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

it("refuses direct-launch panes (shell_pid === pid) with zero signals and no agent.start", async () => {
  const { deps, calls, signals, inspectLocalCalls } = rig({
    oldProc: proc(10, "node", "pi", 10),
  });
  const err = await restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RestartError);
  expect(String(err)).toMatch(/running directly as the pane's root process.*close the pane/);
  expect(signals).toEqual([]);
  expect(inspectLocalCalls).toEqual([]);
  expect(calls.some((c) => c.method === "agent.start")).toBe(false);
});

it("refuses non-shell or wrapper root processes (sh -c, bash wrapper.sh, env, login) with zero signals", async () => {
  for (const root of [
    { name: "sh", argv: ["/bin/sh", "-c", "pi --session /s/a.jsonl"] },
    { name: "bash", argv: ["/bin/bash", "/usr/local/bin/wrapper.sh"] },
    { name: "env", argv: ["/usr/bin/env", "FOO=1", "pi"] },
    { name: "login", argv: ["/usr/bin/login", "-fp", "alice"] },
  ]) {
    const { deps, calls, signals } = rig({
      inspectLocalProcess: async (pid) => ({
        pid,
        name: root.name,
        argv: root.argv,
        cmdline: root.argv.join(" "),
        instanceId: `${pid}@Thu Oct 30 22:13:44 2026`,
      }),
    });
    const err = await restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
    expect(err, root.argv.join(" ")).toBeInstanceOf(RestartError);
    expect(String(err), root.name).toMatch(/root process is not an interactive shell.*close the pane/);
    expect(signals, root.name).toEqual([]);
    expect(calls.some((c) => c.method === "agent.start"), root.name).toBe(false);
  }
});

it("refuses when shell_pid is missing or parent process inspection throws, without signaling", async () => {
  for (const shellPid of [null, "omit"] as const) {
    const { deps, calls, signals, inspectLocalCalls } = rig({
      oldProc: proc(10, "node", "pi", shellPid),
    });
    const err = await restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestartError);
    expect(String(err)).toMatch(/Could not confirm a surviving interactive shell.*nothing was changed/);
    expect(signals).toEqual([]);
    expect(inspectLocalCalls).toEqual([]);
    expect(calls.some((c) => c.method === "agent.start")).toBe(false);
  }

  const failedInspect = rig({
    inspectLocalProcess: async () => {
      throw new Error("EPERM reading /proc/5/cmdline");
    },
  });
  const err = await restartAgent(failedInspect.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RestartError);
  expect(String(err)).toMatch(/Could not confirm a surviving interactive shell.*nothing was changed/);
  expect(failedInspect.signals).toEqual([]);
  expect(failedInspect.calls.some((c) => c.method === "agent.start")).toBe(false);
});

it("refuses with zero signals if the PID start time (instanceId) changes between initial and pre-kill checks", async () => {
  let reads = 0;
  const { deps, calls, signals } = rig({
    readProcessInstanceId: async (pid) => {
      reads += 1;
      return reads === 1 ? `${pid}@Thu Oct 30 22:13:44 2026` : `${pid}@Thu Oct 30 22:13:45 2026`;
    },
  });
  const err = await restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RestartError);
  expect(String(err)).toMatch(/foreground process changed before restart; nothing was changed/);
  expect(signals).toEqual([]);
  expect(calls.some((c) => c.method === "agent.start")).toBe(false);
});

it("refuses with 'Could not verify' (not 'changed') when readProcessInstanceId throws", async () => {
  const initialThrow = rig({
    readProcessInstanceId: async () => {
      throw new Error("ps timed out");
    },
  });
  const err1 = await restartAgent(initialThrow.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err1).toBeInstanceOf(RestartError);
  expect(String(err1)).toMatch(/Could not verify the agent process identity before restart.*ps timed out.*nothing was changed/);
  expect(String(err1)).not.toMatch(/foreground process changed/);
  expect(initialThrow.signals).toEqual([]);

  let reads = 0;
  const preKillThrow = rig({
    readProcessInstanceId: async (pid) => {
      reads += 1;
      if (reads === 1) return `${pid}@Thu Oct 30 22:13:44 2026`;
      throw new Error("ENOENT /proc/10/stat");
    },
  });
  const err2 = await restartAgent(preKillThrow.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err2).toBeInstanceOf(RestartError);
  expect(String(err2)).toMatch(/Could not verify the agent process identity before restart.*ENOENT.*nothing was changed/);
  expect(String(err2)).not.toMatch(/foreground process changed/);
  expect(preKillThrow.signals).toEqual([]);
});

it("refuses with zero signals if the agent becomes working between initial and pre-kill re-check", async () => {
  const { deps, calls, signals } = rig({ status: "idle", preKillStatus: "working" });
  const err = await restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RestartError);
  expect(String(err)).toMatch(/Only an idle or finished agent can be restarted.*working/);
  expect(signals).toEqual([]);
  expect(calls.some((c) => c.method === "agent.start")).toBe(false);
});

it("never invokes inspectLocalProcess or readProcessInstanceId for remote panes (prefix or process_identity)", async () => {
  const byPrefix = rig();
  await expect(restartAgent(byPrefix.deps, piAdapter, { terminalId: "hc:remote-box/t1", paneId: "hc:remote-box/t1" }))
    .rejects.toThrow(/remote host/i);
  expect(byPrefix.inspectLocalCalls).toEqual([]);
  expect(byPrefix.instanceIdCalls).toEqual([]);
  expect(byPrefix.signals).toEqual([]);

  const byIdentity = rig({ identity: { remote: true, host: "lab" } });
  await expect(restartAgent(byIdentity.deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }))
    .rejects.toThrow(/remote host lab/i);
  expect(byIdentity.inspectLocalCalls).toEqual([]);
  expect(byIdentity.instanceIdCalls).toEqual([]);
  expect(byIdentity.signals).toEqual([]);
});

it("succeeds for interactive parent shells (-zsh, bash -l, fish -i) and always reads process identity with fresh: true", async () => {
  for (const shell of [
    { name: "zsh", argv: ["-zsh"] },
    { name: "bash", argv: ["/bin/bash", "-l"] },
    { name: "fish", argv: ["fish", "-i"] },
  ]) {
    const { deps, signals, instanceIdCalls } = rig({
      inspectLocalProcess: async (pid) => interactiveShell(pid, shell.name, shell.argv),
    });
    await expect(restartAgent(deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" }), shell.name).resolves.toEqual({ pid: 20 });
    expect(signals, shell.name).toEqual([10]);
    expect(instanceIdCalls.length, shell.name).toBeGreaterThanOrEqual(2);
    for (const call of instanceIdCalls) {
      expect(call).toEqual({ pid: 10, options: { fresh: true } });
    }
  }
});

it("takes a restarted agent that names the same session another way, as the adapter compares them", async () => {
  const restartedRef = { ...SESSION, kind: "id", value: "the-same" };
  const sameSessionRef = (a: { value: string }, b: { value: string }) => a.value === "the-same" || b.value === "the-same";
  await expect(restartAgent(rig({ restartedRef }).deps, { ...piAdapter, sameSessionRef }, { terminalId: "t1", paneId: "w1:p1" })).resolves.toEqual({ pid: 20 });
  await expect(restartAgent(rig({ restartedRef }).deps, piAdapter, { terminalId: "t1", paneId: "w1:p1" })).rejects.toThrow(/input couldn't be verified/);
});
