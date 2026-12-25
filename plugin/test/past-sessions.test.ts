import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { LocalProcess } from "../server/backend/local-processes.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import type { PastSession, PastSessionSupport } from "../server/harness/past-session-types.js";
import { isUuidSessionId } from "../server/harness/kit/past-session-scan.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { launchAgent, LaunchError, type LaunchDeps } from "../server/launch.js";
import { holdSession, sessionUse } from "../server/past-sessions.js";
import { MUX_RESUME_OPTION } from "../shared/model.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const CWD = "/work/project";
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const saved = (id: string): PastSession => ({ id, ref: { kind: "id", value: id }, title: "SECRET TITLE", updatedAtMs: 1 });
const host = { home: "/h", env: {} };
const ctx = { cwd: CWD, host };

/** pid -> open sessions, or null for "could not be read". Pids not listed throw. */
type Open = Record<number, readonly string[] | null>;
function fakeAdapter(open: Open = {}, sessions: readonly PastSession[] = [saved(A), saved(B)], over: Partial<PastSessionSupport> = {}): HarnessAdapter {
  return {
    ...makeFakeAdapter(),
    isOccupant: (info) => info.foreground_processes.some((entry) => entry.argv?.some((arg) => arg.endsWith("/fake"))),
    launch: { kind: "fake", args: () => ["--model", "m"] },
    resumeArgs: (ref) => ["--resume", ref.value],
    pastSessions: {
      processNames: ["fake"],
      isSessionId: isUuidSessionId,
      list: async () => ({ sessions, truncated: false }),
      openSessions: async ({ pid }) => {
        if (!(pid in open)) throw new Error("unreadable");
        return open[pid]!;
      },
      ...over,
    },
  };
}
const proc = (pid: number, argv: string[] = ["fake"], over: Partial<LocalProcess> = {}): LocalProcess => ({ pid, ppid: 100, name: "fake", argv, ...over });
const use = async (adapter: HarnessAdapter, processes: LocalProcess[] | Error, alive = true) =>
  (await sessionUse(adapter, [saved(A)], ctx, {
    listProcesses: async () => { if (processes instanceof Error) throw processes; return processes; },
    processAlive: () => alive,
  })).get(A);

describe("whether a live process has a session open", () => {
  it("is free only when every live process of the agent was read and has something else open", async () => {
    expect(await use(fakeAdapter({ 1: [B], 2: [] }), [proc(1), proc(2), proc(3, ["bash"], { name: "bash" })])).toEqual({ state: "free" });
    expect(await use(fakeAdapter(), [])).toEqual({ state: "free" });
  });

  it("is running when a process has it open, wherever it runs", async () => {
    expect(await use(fakeAdapter({ 1: null, 2: [B, A] }), [proc(1), proc(2)])).toEqual({ state: "running", pid: 2 });
  });

  it("is unknown when a process can't be read, or the process list can't be", async () => {
    expect(await use(fakeAdapter({ 1: [B], 2: null }), [proc(1), proc(2)])).toEqual({ state: "unknown", pid: 2 });
    expect(await use(fakeAdapter({}), [proc(9)])).toEqual({ state: "unknown", pid: 9 });
    expect(await use(fakeAdapter(), new Error("ps timed out"))).toEqual({ state: "unknown", pid: null });
  });

  it("ignores a process that exited while it was read", async () => {
    expect(await use(fakeAdapter({ 1: null }), [proc(1)], false)).toEqual({ state: "free" });
  });

  it("takes a command line that names it as running while nothing newer is known", async () => {
    for (const argv of [["fake", "--resume", A], ["fake", `--resume=${A}`]]) {
      expect(await use(fakeAdapter({ 1: null }), [proc(1, argv)])).toEqual({ state: "running", pid: 1 });
      expect(await use(fakeAdapter({ 1: [] }), [proc(1, argv)])).toEqual({ state: "running", pid: 1 });
    }
    // The process moved on to another session since.
    expect(await use(fakeAdapter({ 1: [B] }), [proc(1, ["fake", "--resume", A])])).toEqual({ state: "free" });
  });

  it("lets the agent below a launcher script decide, not the launcher's old command line", async () => {
    const launcher = proc(1, ["node", "/bin/fake", "--resume", A], { name: "node" });
    expect(await use(fakeAdapter({ 1: [], 2: [B] }), [launcher, proc(2, ["fake", "--resume", A], { ppid: 1 })])).toEqual({ state: "free" });
    expect(await use(fakeAdapter({ 1: [], 2: [] }), [launcher, proc(2, ["fake", "--resume", A], { ppid: 1 })])).toEqual({ state: "running", pid: 2 });
  });
});

const pane = { pane_id: "p1", terminal_id: "term-1", workspace_id: "w1", tab_id: "t1", focused: false, cwd: CWD, foreground_cwd: CWD, agent_status: "unknown", revision: 1 };
const agentInfo = (session: string | null, over: Partial<AgentInfo> = {}) => ({
  terminal_id: "term-1", name: "paseo-a", agent: "fake", agent_status: "idle", interactive_ready: true, workspace_id: "w1", tab_id: "t1", pane_id: "p1", focused: false, revision: 1,
  ...(session ? { agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: session } } : {}), ...over,
});

/** A backend that starts the agent at once. `processes` is what the process table shows at each check. */
function rig(options: { reported?: string | null; panes?: unknown[]; processes?: () => LocalProcess[]; start?: () => unknown } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let t = 0;
  const count = (method: string) => calls.filter((call) => call.method === method).length;
  const deps: LaunchDeps = {
    request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      t += 10;
      switch (method) {
        case "agent.list": return { type: "agent_list", agents: options.panes ?? [] };
        case "pane.list": return { type: "pane_list", panes: [] };
        case "workspace.create": return { type: "workspace_created", workspace: { workspace_id: "w1" }, tab: { tab_id: "t1" }, root_pane: pane };
        case "agent.start": return options.start ? options.start() : { type: "agent_started", agent: agentInfo(null, { name: String(params.name) }), argv: [] };
        case "agent.get": return { type: "agent_info", agent: agentInfo(options.reported === undefined ? A : options.reported) };
        case "pane.process_info": return { type: "pane_process_info", process_info: { pane_id: "p1", shell_pid: 1, foreground_process_group_id: 2, foreground_processes: [{ pid: 2, name: "fake", argv: ["/bin/fake"] }] } };
        case "workspace.close": return { type: "ok" };
        case "pane.read": return { type: "pane_read", read: { pane_id: "p1", text: "" } };
        default: throw new BackendError("unknown_method", method);
      }
    }),
    now: () => t,
    sleep: async (ms) => { t += ms; },
    makeName: () => "paseo-a",
    checkDirectory: async () => {},
    realpath: async (path) => path,
    resume: { host, listProcesses: async () => options.processes?.() ?? [], processAlive: () => true },
  };
  return { deps, calls, count, elapsed: () => t };
}
const config = (resume: unknown): ProviderSessionConfig => ({
  cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false, providerOptions: { [MUX_RESUME_OPTION]: resume as never },
});
const launch = (r: ReturnType<typeof rig>, resume: unknown, adapter = fakeAdapter()) => launchAgent(r.deps, adapter, config(resume), new AbortController().signal);
const refusal = async (promise: Promise<unknown>): Promise<LaunchError> => {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(LaunchError);
  expect((error as LaunchError).message).not.toContain("SECRET TITLE");
  return error as LaunchError;
};

describe("launching with a saved session", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("puts the resume arguments first and returns the resumed session", async () => {
    const r = rig();
    await expect(launch(r, A)).resolves.toMatchObject({ sessionRef: { kind: "id", value: A } });
    expect(r.calls.find((call) => call.method === "agent.start")!.params.args).toEqual(["--resume", A, "--model", "m"]);
  });

  it("starts a new session when nothing was picked", async () => {
    for (const none of [undefined, null]) {
      const r = rig({ reported: B });
      await launch(r, none);
      expect(r.calls.find((call) => call.method === "agent.start")!.params.args).toEqual(["--model", "m"]);
    }
  });

  it.each([
    ["shell text", `${A}; touch /tmp/x`], ["substitution", "$(id)"], ["a flag", "--dangerously-skip-permissions"], ["a path", "../../etc/passwd"],
    ["a newline", `${A}\n`], ["an id prefix", A.slice(0, 8)], ["an empty string", ""], ["an object", { id: A }], ["an array", [A]], ["a number", 7],
  ])("refuses %s before touching the backend, without repeating it", async (_name, hostile) => {
    const r = rig();
    const listed = vi.fn(async () => ({ sessions: [saved(A)], truncated: false }));
    const error = await refusal(launch(r, hostile, fakeAdapter({}, [], { list: listed })));
    expect(error.code).toBe("resume_refused");
    if (typeof hostile === "string" && hostile) expect(error.message).not.toContain(hostile.trim());
    expect(listed).not.toHaveBeenCalled();
    expect(r.calls).toEqual([]);
  });

  it("refuses a well-formed id that is not one of this folder's sessions, and an agent that can't resume", async () => {
    const r = rig();
    expect((await refusal(launch(r, A, fakeAdapter({}, [saved(B)])))).message).toMatch(/no saved session/);
    expect((await refusal(launch(r, A, { ...fakeAdapter(), pastSessions: undefined }))).message).toMatch(/can't be resumed/);
    expect((await refusal(launch(r, A, fakeAdapter({}, [saved(A)], { unavailableReason: async () => "Install the helper." })))).message).toBe("Install the helper.");
    expect(r.calls).toEqual([]);
  });

  it("refuses a session that is running, in a pane or elsewhere, and one it can't tell about", async () => {
    const inPane = rig({ panes: [agentInfo(A)] });
    expect((await refusal(launch(inPane, A))).message).toMatch(/already open in a running/);
    const elsewhere = rig({ processes: () => [proc(7)] });
    expect((await refusal(launch(elsewhere, A, fakeAdapter({ 7: [A] })))).message).toMatch(/already open .*PID 7/);
    const unknown = rig({ processes: () => [proc(8)] });
    expect((await refusal(launch(unknown, A, fakeAdapter({ 8: null }, undefined, { unknownHint: "Hint." })))).message).toMatch(/couldn't tell .*PID 8.*Hint\./);
    for (const r of [inPane, elsewhere, unknown]) expect(r.count("workspace.create") + r.count("agent.start")).toBe(0);
  });

  it("checks again right before the start, and removes the pane it made", async () => {
    let checks = 0;
    const r = rig({ processes: () => (++checks > 1 ? [proc(7)] : []) });
    const error = await refusal(launch(r, A, fakeAdapter({ 7: [A] })));
    expect(error.code).toBe("resume_refused");
    expect([r.count("workspace.create"), r.count("workspace.close"), r.count("agent.start")]).toEqual([1, 1, 0]);
  });

  it("reports an agent that came up in another session, and leaves it running", async () => {
    const r = rig({ reported: B });
    const error = await refusal(launch(r, A));
    expect(error).toMatchObject({ code: "not_ready", message: expect.stringMatching(/different session/) });
    expect(r.count("workspace.close")).toBe(0);
    holdSession(fakeAdapter(), { kind: "id", value: A }, () => Date.now() + 120_000)!();
  });

  it("returns an agent that reports no session after a short wait", async () => {
    const r = rig({ reported: null });
    await expect(launch(r, A)).resolves.toMatchObject({ sessionRef: null });
    expect(r.elapsed()).toBeGreaterThan(5_000);
  });

  it("never starts one session twice at the same time", async () => {
    const r = rig();
    const results = await Promise.allSettled([launch(r, A), launch(r, A)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(r.count("agent.start")).toBe(1);
    await launch(r, A); // released afterwards
  });

  it("keeps the session reserved for a while after a start that may still happen, not after a definite refusal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const lost = rig({ start: () => { throw new BackendError("timeout", "no answer"); }, reported: null });
    lost.deps.request = ((inner) => mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "agent.get") throw new BackendError("agent_not_found", "none");
      return inner(method as never, params as never);
    }))(lost.deps.request);
    await refusal(launch(lost, A));
    expect((await refusal(launch(rig(), A))).message).toMatch(/already being started/);
    vi.setSystemTime(Date.now() + 61_000);
    await launch(rig(), A);

    const rejected = rig({ start: () => { throw new BackendError("unsupported_agent_kind", "refused"); } });
    await refusal(launch(rejected, A));
    await launch(rig(), A);
  });
});
